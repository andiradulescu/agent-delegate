import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdirSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {spawn,spawnSync,execFileSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {invocation,execute,agents} from './agents.mjs'

const home = join(homedir(), '.agent-delegate')
const root = realpathSync(process.cwd())
const pollMs = 250
// Match the two-worker resource limit across all hosts.
const workerLimit = 2
const active = ['queued','running','cancelling']
process.umask(0o077)
mkdirSync(home,{recursive:true})
const db = new DatabaseSync(join(home,'jobs.db'),{timeout:5000})
db.exec(`CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, root TEXT, options TEXT, status TEXT, created INTEGER,
  owner INTEGER, updated INTEGER, event TEXT, output TEXT, parent TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS active_turn ON jobs(parent)
    WHERE status IN ('queued','running','cancelling')`)

function update(id,status,output) {
  db.prepare('UPDATE jobs SET status=?,output=?,updated=? WHERE id=?')
    .run(status,JSON.stringify(output),Date.now(),id)
}

function recover() {
  for (const row of db.prepare("SELECT id,owner FROM jobs WHERE status IN ('queued','running','cancelling')").all()) {
    try { process.kill(row.owner,0) }
    catch (error) {
      if (error.code !== 'ESRCH') throw error
      update(row.id,'failed',{error:'Worker supervisor exited unexpectedly. Check the workspace before retrying.'})
    }
  }
}

export function get(id) {
  recover()
  const row = db.prepare('SELECT * FROM jobs WHERE id=? AND root=?').get(id,root)
  if (!row) throw Error('Unknown job in this project')
  const {status,created,updated,event,parent} = row
  return {id,status,created,updated,event,parent,...JSON.parse(row.options),...JSON.parse(row.output)}
}

export function list() {
  return db.prepare('SELECT id FROM jobs WHERE root=? ORDER BY created DESC').all(root)
    .map(({id}) => {
      const {result,...summary} = get(id)
      return summary
    })
}

export function catalog() {
  return agents.map(agent => {
    const probe = spawnVersion(agent)
    return {agent,available:probe.status === 0,version:probe.stdout?.trim(),error:probe.error?.message}
  })
}
function spawnVersion(agent) {
  return spawnSync(agent,['--version'],{encoding:'utf8',timeout:5000})
}

// One turn defaults to 30 minutes. Node timers accept signed 32-bit milliseconds.
export async function start({agent,task,mode='read-only',model,effort,timeout=1800},parent=null) {
  if (process.env.DELEGATE_CHILD) throw Error('Recursive delegation refused')
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > Math.floor(0x7fffffff/1000)) throw Error('Invalid timeout in seconds')
  let cwd = root, session
  if (parent) {
    const prior = get(parent)
    if (prior.status !== 'completed') throw Error('Follow-ups require a completed job')
    void ({agent,mode,model,effort,cwd,session} = prior)
  }
  const id = randomUUID()
  const options = {agent,mode,model,effort,session,cwd,timeout}
  invocation(options,task)
  db.exec('BEGIN IMMEDIATE')
  try {
    recover()
    const {count} = db.prepare("SELECT count(*) AS count FROM jobs WHERE status IN ('running','queued','cancelling')").get()
    if (count >= workerLimit) throw Error('Two workers already running')
    if (parent && db.prepare("SELECT id FROM jobs WHERE parent=? AND status IN ('completed','queued','running','cancelling')").get(parent))
      throw Error('Use the latest turn in this conversation')
    if (mode === 'worktree' && !parent) options.cwd = join(home,'worktrees',id)
    const now = Date.now()
    db.prepare("INSERT INTO jobs VALUES (?,?,?,'queued',?,?,?,NULL,NULL,?)")
      .run(id,root,JSON.stringify(options),now,process.pid,now,parent)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const worker = spawn(process.execPath,[join(import.meta.dirname,'worker.mjs'),id],{
    detached:true,stdio:['pipe','ignore','ignore']
  })
  try {
    await new Promise((resolve,reject) => {
      worker.once('error',reject)
      worker.stdin.on('error',reject)
      worker.stdin.end(task,resolve)
    })
    db.prepare("UPDATE jobs SET owner=? WHERE id=? AND status='queued'").run(worker.pid,id)
    worker.unref()
    return get(id)
  } catch (error) {
    update(id,'failed',{error:error.message})
    throw error
  }
}

export function cancel(id) {
  get(id)
  db.prepare("UPDATE jobs SET status='cancelling' WHERE id=? AND status IN ('queued','running')").run(id)
  return get(id)
}

export async function wait(ids,seconds=30,signal) {
  if (!Array.isArray(ids) || !ids.length || !Number.isSafeInteger(seconds) || seconds<0) throw Error('Expected job IDs and nonnegative seconds')
  const deadline = Date.now()+seconds*1000
  while (true) {
    const jobs = ids.map(get)
    if (Date.now()>=deadline || jobs.every(job => !active.includes(job.status))) return jobs
    await sleep(pollMs,undefined,{signal})
  }
}

export async function supervise(id,task) {
  const claimed = db.prepare("UPDATE jobs SET status='running',owner=? WHERE id=? AND root=? AND status='queued'")
    .run(process.pid,id,root)
  if (!claimed.changes) {
    if (get(id).status === 'cancelling') update(id,'cancelled',{})
    return
  }
  const job = get(id)
  const controller = new AbortController()
  const cancelRun = () => controller.abort(Error('Cancelled'))
  process.on('SIGTERM',cancelRun)
  const cancelled = () => db.prepare('SELECT status FROM jobs WHERE id=?').get(id).status === 'cancelling'
  const watcher = setInterval(() => { if (cancelled()) cancelRun() },pollMs)
  const deadline = setTimeout(() => controller.abort(Error('Worker deadline exceeded')),job.timeout*1000)
  try {
    if (job.mode === 'worktree' && !job.parent) {
      execFileSync('git',['worktree','add','-b','delegate/'+id,job.cwd,'HEAD'],{stdio:'pipe'})
    }
    const progress = event => {
      if (event) db.prepare('UPDATE jobs SET event=?,updated=? WHERE id=?').run(event,Date.now(),id)
    }
    const answer = await execute(job,task,{signal:controller.signal,progress})
    update(id,'completed',answer)
  } catch (error) {
    update(id,cancelled() ? 'cancelled' : 'failed',{error:error.message})
  } finally {
    clearInterval(watcher)
    clearTimeout(deadline)
    process.off('SIGTERM',cancelRun)
  }
}
