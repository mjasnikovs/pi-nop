import type {ToolDefinition} from '@earendil-works/pi-coding-agent'

import {askToolName} from '../ask/ask'
import {searchDefinition} from '../search/search'
import {docsDefinition} from '../subagent/docs/docs'
import {fetchDefinition} from '../subagent/fetch/fetch'
import {subagentDefinition} from '../subagent/subagent'

/** The main agent's pi-nop research tools, which the /plan subagent gets too. */
const researchDefinitions = [
    subagentDefinition,
    fetchDefinition,
    docsDefinition,
    searchDefinition
] as ToolDefinition[]
const researchTools = researchDefinitions.map(tool => tool.name)
/** The tools a handed step may name: what the main agent has from pi-nop. */
const handedTools = [...researchTools, askToolName]

export {handedTools, researchDefinitions, researchTools}
