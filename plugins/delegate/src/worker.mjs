import { supervise } from './jobs.mjs'
import { text } from 'node:stream/consumers'
await supervise(process.argv[2], await text(process.stdin))
