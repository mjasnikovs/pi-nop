import type {AgentSession, ExtensionAPI} from '@earendil-works/pi-coding-agent'

import {off, read, safeConfig, toolCallMinutes} from '../config/config'
import {addShellTimeout} from '../main/shellTimeout'

type Written = {
    paths: () => string[]
    note: () => string | undefined
    named: (error: unknown) => unknown
}

const changesFiles = new Set(['edit', 'write'])

const trackWritten = (session: AgentSession): Written => {
    const paths = new Set<string>()
    let ranShell = false
    // Counted at the start: pi ends an edit that Esc cut off after it reached the disk as an error.
    session.subscribe(event => {
        if (event.type !== 'tool_execution_start') return
        if (event.toolName === 'bash') ranShell = true
        const {path} = event.args as {path?: unknown}
        if (changesFiles.has(event.toolName) && typeof path === 'string') paths.add(path)
    })

    const written = (): string[] => [...paths]
    const list = (): string =>
        written().join(', ') + (ranShell ? ' (its shell commands may have changed more)' : '')

    return {
        paths: written,
        note: () =>
            written().length === 0 ?
                undefined
            :   `[SYSTEM NOTE: The files written so far are still on disk: ${list()}. Redo the `
                + 'work by reading them first and changing only what is missing or wrong.]',
        named: error =>
            written().length === 0 ?
                error
            :   new Error(
                    `${error instanceof Error ? error.message : String(error)}. `
                        + `It stopped partway. Files it wrote: ${list()}. Check them before you go on.`,
                    {cause: error}
                )
    }
}

const capShellTimeout = (pi: ExtensionAPI): void => {
    pi.on('tool_call', event => {
        const minutes = read(safeConfig(), toolCallMinutes)
        if (minutes !== off) addShellTimeout(event, minutes)
        return undefined
    })
}

export {capShellTimeout, trackWritten}
export type {Written}
