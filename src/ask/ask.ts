import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent'
import {stripTerminalSequences} from '@earendil-works/pi-tui'
import {Type} from 'typebox'

const askToolName = 'ask_user'
const maxOptions = 5
const ownAnswer = 'Type my own answer'

enum AskUserErrors {
    NoUser = 'No user can answer here. Decide yourself and say what you chose.',
    Question = 'Ask the user one question.',
    Options = `Give 2 to ${maxOptions} options.`,
    Closed = 'The user closed the question.'
}

// Measured as written: the last sentence beat the old text in a blind race (PLANNING_MODE.md, section 19).
const askDescription =
    `Ask the user one question. ${AskUserErrors.Options} The box adds a row where the user types `
    + 'their own answer, so give no option for that. Call once per question. '
    + 'Make each option a complete, actionable answer without placeholders.'

type Asked = {question: string; options: string[]}

const distinctOptions = (options: string[]): string[] => [
    ...new Set(
        options.map(option => stripTerminalSequences(option).trim()).filter(option => option !== '')
    )
]

const isOwnAnswer = (option: string): boolean => option.toLowerCase() === ownAnswer.toLowerCase()

const closed = (ctx: ExtensionContext): never => {
    // Not terminate: pi stops early only when every result in the message sets it.
    ctx.abort()
    throw new Error(AskUserErrors.Closed)
}

const answer = async (
    ctx: ExtensionContext,
    asked: Asked,
    signal: AbortSignal | undefined
): Promise<string> => {
    const picked = await ctx.ui.select(asked.question, [...asked.options, ownAnswer], {signal})

    if (picked === undefined) return closed(ctx)
    if (picked !== ownAnswer) return picked

    const typed = (await ctx.ui.input(asked.question, undefined, {signal}))?.trim()

    if (signal?.aborted === true) throw new Error(AskUserErrors.Closed)
    return typed === undefined || typed === '' ? answer(ctx, asked, signal) : typed
}

const asked = (question: string, options: string[]): Asked => {
    const shown = stripTerminalSequences(question).trim()
    const offered = distinctOptions(options).filter(option => !isOwnAnswer(option))

    if (shown === '') throw new Error(AskUserErrors.Question)
    if (offered.length < 2 || offered.length > maxOptions) throw new Error(AskUserErrors.Options)
    return {question: shown, options: offered}
}

export default function (pi: ExtensionAPI) {
    pi.registerTool({
        name: askToolName,
        label: 'Ask user',
        description: askDescription,
        parameters: Type.Object({question: Type.String(), options: Type.Array(Type.String())}),
        // Calls after the ask in the same message wait, so an Esc abort skips them.
        executionMode: 'sequential',
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            if (!ctx.hasUI) throw new Error(AskUserErrors.NoUser)

            const text = await answer(ctx, asked(params.question, params.options), signal)
            return {content: [{type: 'text', text: `Answer: ${text}`}], details: {}}
        }
    })
}

export {askDescription, AskUserErrors, askToolName, distinctOptions, maxOptions, ownAnswer}
