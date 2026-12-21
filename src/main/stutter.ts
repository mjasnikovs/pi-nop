import {DEFAULT_MAX_BYTES} from '@earendil-works/pi-coding-agent'

import type {Guard} from '../subagent/guards/guard'
import {noop} from '../subagent/guards/guard'

// MAGIC NUMBER: measured in PLANNING_MODE section 22. A user can ask for an even grid of 4 KB, and the
// saved runaway was 285 KB.
const span = DEFAULT_MAX_BYTES
const longestChunk = 64

const stutters = (text: string): boolean => {
    for (let size = 1; size <= longestChunk; size += 1)
        if (text.slice(size) === text.slice(0, -size)) return true

    return false
}

// For the answer and for tool calls, where a user can ask for many equal lines.
const createStutter = (trip: () => void): Guard => {
    let tail = ''

    return {
        onEvent: event => {
            if (event.type !== 'message_update') return
            const update = event.assistantMessageEvent
            if (update.type === 'toolcall_start' || update.type === 'text_start') tail = ''
            if (update.type !== 'toolcall_delta' && update.type !== 'text_delta') return

            tail = (tail + update.delta).slice(-span)
            if (tail.length === span && stutters(tail)) trip()
        },
        dispose: noop
    }
}

export {createStutter}
