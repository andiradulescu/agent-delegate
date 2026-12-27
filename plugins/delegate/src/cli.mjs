import {execute} from './agents.mjs'
const [action,agent,task] = process.argv.slice(2)
try {
  if (action !== 'run') throw Error('Expected run <agent> <task>')
  console.log(JSON.stringify(await execute({agent},task)))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
