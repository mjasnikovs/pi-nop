import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent'

import {loadSafely, mainGuards, off, read, restarts, toolCallMinutes} from '../config/config'
import type {NopConfig} from '../config/config'
import {createRunaway, dropMessage, runawayNote} from './runaway'
import {createSameCall, sameCallNote} from './sameCall'
import {addShellTimeout} from './shellTimeout'
import {isSilent, silentNote} from './silent'

const note = (content: string) => ({customType: 'pi-nop-guard', content, display: true})

const tell = (ctx: ExtensionContext, text: string): void => {
    if (ctx.hasUI) ctx.ui.notify(text, 'warning')
    else console.error(text)
}

const createGuards = (config: NopConfig) => {
    if (read(config, mainGuards) === off) return undefined
    return {
        minutes: read(config, toolCallMinutes),
        notesLeft: read(config, restarts),
        sameCall: createSameCall(),
        runaway: createRunaway(),
        noted: false,
        turnOver: false
    }
}

const main = (pi: ExtensionAPI): void => {
    let guards: ReturnType<typeof createGuards>
    // Not in guards: a queued user message can start new ones before the stopped run settles.
    let runawayStopped = false
    let configBroken = false

    const spendNote = (active: NonNullable<typeof guards>): boolean => {
        if (active.notesLeft === 0) return false
        active.notesLeft -= 1
        return true
    }

    const startGuards = (ctx: ExtensionContext): void => {
        const {config, broken} = loadSafely(configBroken ? undefined : ctx)
        configBroken = broken
        guards = createGuards(config)
    }
    // A custom message is a guard's note or comes from another extension, which can start a turn.
    pi.on('message_start', ({message}, ctx) => {
        if (message.role === 'assistant' && guards !== undefined) guards.noted = false
        if (message.role === 'custom' && guards !== undefined) guards.turnOver = false
        else if (message.role === 'user' || message.role === 'custom') startGuards(ctx)
    })

    pi.on('tool_call', (event, ctx) => {
        if (guards === undefined) return undefined
        // First: tool_result sees this timeout, so the lookup must too. Nested calls can hang as well.
        if (guards.minutes !== off) addShellTimeout(event, guards.minutes)
        if (event.parentToolCallId !== undefined) return undefined

        const block = {block: true, reason: sameCallNote(event.toolName)}
        // pi ends the turn only when every call of the message asks for it.
        if (guards.turnOver)
            return {...block, reason: 'Blocked: this turn is over.', terminate: true}
        if (!guards.sameCall.blocked(event.toolName, event.input)) return undefined
        // One note a message: the model reads them only after all its calls.
        if (guards.noted) return block
        guards.noted = spendNote(guards)
        if (guards.noted) return block

        guards.turnOver = true
        tell(
            ctx,
            `No more tool calls this turn: the model keeps making the same ${event.toolName} call.`
        )
        return {...block, terminate: true}
    })

    pi.on('tool_result', event => {
        if (event.parentToolCallId === undefined) guards?.sameCall.returned(event)
    })

    pi.on('message_update', (event, ctx) => {
        // Updates still arrive after a stop, the user's Esc included.
        if (guards === undefined || ctx.signal?.aborted === true) return
        if (!guards.runaway.isLooping(event)) return
        runawayStopped = true
        ctx.abort()
    })

    pi.on('turn_end', (event, ctx) => {
        if (guards === undefined) return undefined
        if (runawayStopped) return dropMessage(event)
        if (!isSilent(event) || ctx.signal?.aborted === true) return undefined
        if (spendNote(guards))
            return {
                entries: [...event.entries, {type: 'custom_message', ...note(silentNote)}],
                continue: true
            }
        tell(ctx, 'The model ended its turn with no answer.')
        return undefined
    })

    // Another extension can make the run go on from here.
    pi.on('agent_before_settle', () => {
        if (guards !== undefined) guards.turnOver = false
    })

    // A stopped turn cannot go on from turn_end, so the note starts a new one here.
    pi.on('agent_settled', (_event, ctx) => {
        const active = guards
        const stopped = runawayStopped
        guards = undefined
        runawayStopped = false
        if (active === undefined || !stopped) return

        if (!spendNote(active)) {
            tell(ctx, 'Turn stopped: the model keeps writing the same text over and over.')
            return
        }

        guards = {...active, runaway: createRunaway()}
        pi.sendMessage(note(runawayNote), {triggerTurn: true})
    })
}

export default main
