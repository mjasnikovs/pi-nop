import {isDeepStrictEqual} from 'node:util'
import type {ToolResultEvent} from '@earendil-works/pi-coding-agent'

import {callKey} from '../subagent/guards/key'
import {workName} from '../subagent/work'

type Content = ToolResultEvent['content']
type Seen = {name: string; content: Content; isError: boolean; times: number}

// MAGIC NUMBER: measured in PLANNING_MODE section 22. It met every saved loop and no healthy run.
const allowed = 3
const changesFiles = new Set(['edit', 'write', workName])

const sameCallNote = (name: string): string =>
    `Blocked: this ${name} call gave the same result ${allowed} times. Do something different, or `
    + 'answer.'

// pi saves long output to a new file each time and names it in the result.
const savedOutput = /Full output: .+\]$/m
const comparable = (content: Content): Content =>
    content.map(block =>
        block.type === 'text' ? {...block, text: block.text.replace(savedOutput, '')} : block
    )

const createSameCall = () => {
    const seen = new Map<string, Seen>()

    const forgetOthers = (): void => {
        for (const [key, {name}] of seen) if (!changesFiles.has(name)) seen.delete(key)
    }

    return {
        blocked: (name: string, input: unknown): boolean =>
            (seen.get(callKey(name, input))?.times ?? 0) >= allowed,
        returned: (event: ToolResultEvent): void => {
            const {toolName: name, isError} = event
            const content = comparable(event.content)
            const key = callKey(name, event.input)
            const last = seen.get(key)
            // A repeated edit is the loop itself, so only a new one is progress.
            const isNew = last === undefined || last.isError
            if (changesFiles.has(name) && !isError && isNew) forgetOthers()

            const times = isDeepStrictEqual(last?.content, content) ? (last?.times ?? 0) + 1 : 1
            seen.set(key, {name, content, isError, times})
        }
    }
}

export {createSameCall, sameCallNote}
