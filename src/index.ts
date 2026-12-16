import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'

import ask from './ask/ask'
import config from './config/command'
import webSearch from './search/search'
import docsTool from './subagent/docs/docs'
import fetchTool from './subagent/fetch/fetch'
import review from './subagent/review/review'
import plan from './plan/plan'
import subagent from './subagent/subagent'

export default function (pi: ExtensionAPI) {
    config(pi)
    subagent(pi)
    fetchTool(pi)
    docsTool(pi)
    review(pi)
    webSearch(pi)
    ask(pi)
    plan(pi)
}
