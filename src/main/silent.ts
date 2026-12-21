import type {TurnEndEvent} from '@earendil-works/pi-coding-agent'
import {contentText} from '@earendil-works/pi-ai'

const silentNote =
    '[SYSTEM NOTE: Your last message was empty. Call the tool you need, or write the answer.]'

const isSilent = ({message}: TurnEndEvent): boolean =>
    message.role === 'assistant'
    && message.stopReason === 'stop'
    && !message.content.some(block => block.type === 'toolCall')
    && contentText(message.content).trim() === ''

export {isSilent, silentNote}
