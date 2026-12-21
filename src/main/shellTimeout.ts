import type {ToolCallEvent} from '@earendil-works/pi-coding-agent'
import {isToolCallEventType} from '@earendil-works/pi-coding-agent'

const isShell = (event: ToolCallEvent) =>
    isToolCallEventType('bash', event) || isToolCallEventType('powershell', event)

// pi reads the timeout from the call's own arguments and has no default for it.
const addShellTimeout = (event: ToolCallEvent, minutes: number): void => {
    if (isShell(event)) event.input.timeout ??= minutes * 60
}

export {addShellTimeout}
