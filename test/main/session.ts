import {mock} from 'bun:test'
import type {ExtensionAPI, ExtensionUIContext} from '@earendil-works/pi-coding-agent'
import * as pi from '@earendil-works/pi-coding-agent'
import type {FauxResponseFactory, FauxResponseStep, Provider} from '@earendil-works/pi-ai'
import {createAssistantMessageEventStream, fauxProvider} from '@earendil-works/pi-ai'
import {Type} from 'typebox'

import {agentDir} from '../agentDir'

type Call = {command?: string; path?: string; text?: string; timeout?: number}

const parameters = Type.Object({
    command: Type.Optional(Type.String()),
    path: Type.Optional(Type.String()),
    text: Type.Optional(Type.String()),
    timeout: Type.Optional(Type.Number())
})

const textOf = (content: unknown): string =>
    typeof content === 'string' ? content : (
        (content as {type: string; text?: string}[]).map(block => block.text ?? block.type).join('')
    )

/** A server whose whole answer is already on the way when pi stops it. */
const bursting = (provider: Provider): Provider => ({
    ...provider,
    streamSimple: (model, context, options) => {
        const burst = createAssistantMessageEventStream()
        void (async () => {
            const events = []
            const source = provider.streamSimple(model, context, {...options, signal: undefined})
            for await (const event of source) events.push(event)
            for (const event of events) burst.push(event)
        })()
        return burst
    }
})

/** A real pi session on a scripted model, with some of its tools swapped for fakes. */
const openSession = async (
    extension: (api: ExtensionAPI) => void,
    {ui = true, burst = false} = {}
) => {
    const faux = fauxProvider({
        tokensPerSecond: 1_000_000,
        tokenSize: {min: 500, max: 500}
    })
    const ran: [string, Call][] = []
    const requests: string[][] = []

    const fakes = (api: ExtensionAPI): void => {
        api.registerProvider(burst ? bursting(faux.provider) : faux.provider)
        for (const name of ['bash', 'powershell', 'edit', 'read'])
            api.registerTool({
                name,
                label: name,
                description: name,
                parameters,
                execute: async (_id, call) => {
                    ran.push([name, call])
                    return {
                        content: [{type: 'text', text: 'same'}],
                        details: undefined
                    }
                }
            })
    }

    const settingsManager = pi.SettingsManager.inMemory()
    const resourceLoader = new pi.DefaultResourceLoader({
        cwd: agentDir,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [fakes, extension]
    })
    await resourceLoader.reload()
    const {session} = await pi.createAgentSession({
        cwd: agentDir,
        agentDir,
        settingsManager,
        resourceLoader,
        sessionManager: pi.SessionManager.inMemory(agentDir),
        model: faux.getModel()
    })

    const notify = mock((_text: string, _level?: string) => undefined)
    const onError = mock()
    await session.bindExtensions({
        ...(ui ? {uiContext: {notify} as unknown as ExtensionUIContext} : {}),
        onError
    })

    const answer = (...steps: FauxResponseStep[]): void =>
        faux.setResponses(
            steps.map(step => async (...request: Parameters<FauxResponseFactory>) => {
                requests.push(
                    request[0].messages
                        .filter(message => message.role !== 'system')
                        .map(message => `${message.role}: ${textOf(message.content)}`)
                )
                return typeof step === 'function' ? step(...request) : step
            })
        )

    return {
        session,
        answer,
        notify,
        onError,
        ran,
        requests,
        left: faux.getPendingResponseCount
    }
}

export {openSession}
