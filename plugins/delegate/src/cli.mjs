import {parseArgs} from 'node:util'
import {text} from 'node:stream/consumers'
import {start,wait,get,list,catalog,cancel} from './jobs.mjs'

async function main() {
  const {values,positionals:[action,id,...rest]} = parseArgs({
    options:{model:{type:'string'},effort:{type:'string'},mode:{type:'string'},
      timeout:{type:'string'},background:{type:'boolean'}},allowPositionals:true
  })
  if (action === 'agents') return catalog()
  if (action === 'list') return list()
  if (action === 'result') return get(id)
  if (action === 'cancel') return cancel(id)
  if (action === 'wait') return wait([id,...rest],Number(values.timeout ?? 30))
  if (action !== 'run' && action !== 'send') throw Error('Use agents, run <agent> <task>, list, result <id>, send <id> <task>, wait <ids>, or cancel <id>')
  const task = rest.length === 1 && rest[0] === '-' ? await text(process.stdin) : rest.join(' ')
  const job = await start({...values,agent:id,task,timeout:Number(values.timeout ?? 1800)},action === 'send' ? id : null)
  if (values.background) return job
  process.once('SIGINT',() => cancel(job.id))
  const [result] = await wait([job.id],job.timeout+10)
  if (result.status !== 'completed') process.exitCode = 1
  return result
}

try { console.log(JSON.stringify(await main(),null,2)) }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
