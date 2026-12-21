import type {
    BoundaryResult,
    MessageUpdateEvent,
    TurnEndEvent
} from '@earendil-works/pi-coding-agent'

import {createCircle} from '../subagent/guards/circle'
import {createRepeat} from '../subagent/guards/repeat'
import {createVisited} from '../subagent/guards/visited'
import {createStutter} from './stutter'

const runawayNote =
    '[SYSTEM NOTE: Your last message repeated itself and was removed. Go on with the task.]'

const createRunaway = () => {
    let tripped = false

    const trip = (): void => {
        tripped = true
    }

    // Stays empty: it only fills their hint, and main sends its own note.
    const visited = createVisited()
    const forThinking = [createRepeat(trip, visited), createCircle(trip, visited)]
    const forOutput = [createStutter(trip)]

    return {
        isLooping: (event: MessageUpdateEvent): boolean => {
            const isThinking = event.assistantMessageEvent.type.startsWith('thinking')
            for (const guard of isThinking ? forThinking : forOutput) guard.onEvent(event)
            return tripped
        }
    }
}

// pi leaves a stopped message out of the next request but still counts its size.
const dropMessage = (event: TurnEndEvent): BoundaryResult => ({
    entries: [
        ...event.entries,
        ...[event.messageEntryId, ...event.toolResultEntryIds].map(targetId => ({
            type: 'context_edit' as const,
            targetId,
            replacement: null
        }))
    ]
})

export {createRunaway, dropMessage, runawayNote}
