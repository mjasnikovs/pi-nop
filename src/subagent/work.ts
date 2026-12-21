import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'
import {Type} from 'typebox'

import {runSubagent, subagentsTool, SubagentTools} from './subagent'

const prompt = `You are a worker agent with full capabilities. You operate in an isolated context window to handle delegated tasks without polluting the main conversation.

Work autonomously to complete the assigned task. Use all available tools as needed. Change only what the task needs.

Output format when finished:

## Completed
What was done, and the result of the checks you ran.

## Files Changed
- \`path/to/file.ts\` - what changed, with the names it exports

## Notes (if any)
Anything the main agent should know.`

const workName = 'subagent-work'

// Measured as written (PLANNING_MODE.md, section 24).
const description = `Dispatch an isolated worker subagent that can write code: it reads, edits and creates files, runs commands, and returns a short report of what changed. The worker is the same model as you with a fresh, empty context. It sees nothing of this conversation: put in the task the goal, the decisions and limits that apply, the files it may write, and the command that proves it works.

Delegate only concrete, bounded tasks that can run independently. Keep immediate critical-path work local when your next action depends on it. Do not duplicate work between you and the worker. Run workers concurrently only when their tasks are independent, with disjoint write scopes; launch them in a single message.`

// Measured as written (PLANNING_MODE.md, section 24).
const workHint = `Parts this plan spells out as independent, with separate files, can go to ${workName} workers in one message.`

const workDefinition = {
    ...subagentsTool({
        name: workName,
        label: 'Subagent Work',
        description,
        parameters: Type.Object({
            task: Type.String({description: 'Task for the worker to carry out.'})
        }),
        title: args => args?.task,
        config: 'subagent-work',
        run: (params, signal, onUpdate, options) =>
            runSubagent(params.task, signal, onUpdate, {
                ...options,
                prompt,
                writes: true,
                tools: [
                    ...options.tools,
                    SubagentTools.Edit,
                    SubagentTools.Write,
                    SubagentTools.Bash
                ]
            })
    })
}

export {workHint, workName}

export default function (pi: ExtensionAPI) {
    pi.registerTool(workDefinition)
}
