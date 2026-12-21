import {describe, expect, mock, test} from 'bun:test'
import {rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'

import {agentDir, getAgentDir, useAgentDir} from '../agentDir'

const actual = await import('@earendil-works/pi-coding-agent')
await mock.module('@earendil-works/pi-coding-agent', () => ({...actual, getAgentDir}))
const {capShellTimeout} = await import('../../src/subagent/written')
const configPath = join(agentDir, 'pi-nop.json')
useAgentDir()

type Input = {command?: string; path?: string; timeout?: number}

const shell = (config: object | undefined, toolName: string, input: Input): Input => {
    rmSync(configPath, {force: true})
    if (config !== undefined) writeFileSync(configPath, JSON.stringify(config))
    let handler: ((event: unknown) => unknown) | undefined
    capShellTimeout({
        on: (_name: string, listener: (event: unknown) => unknown) => {
            handler = listener
        }
    } as unknown as ExtensionAPI)
    handler?.({type: 'tool_call', toolCallId: 'id', toolName, input})
    return input
}
describe('capShellTimeout', () => {
    test("a worker's shell command gets toolCallMinutes as its timeout", () => {
        expect(shell(undefined, 'bash', {command: 'bun test'}).timeout).toBe(900)
        expect(shell({toolCallMinutes: 5}, 'bash', {command: 'bun test'}).timeout).toBe(300)
    })

    test('a timeout of its own, another tool, or the setting off is left alone', () => {
        expect(shell(undefined, 'bash', {command: 'x', timeout: 2}).timeout).toBe(2)
        expect(shell(undefined, 'read', {path: 'a'}).timeout).toBeUndefined()
        expect(shell({toolCallMinutes: 'off'}, 'bash', {command: 'x'}).timeout).toBeUndefined()
    })
})
