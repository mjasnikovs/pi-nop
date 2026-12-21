import {afterAll, beforeEach, describe, expect, mock, test} from 'bun:test'
import type {
    ExtensionAPI,
    ExtensionCommandContext,
    RegisteredCommand
} from '@earendil-works/pi-coding-agent'
import type {Component} from '@earendil-works/pi-tui'
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs'
import {join} from 'node:path'
import {agentDir, getAgentDir, useAgentDir} from '../agentDir'
import {tempTree} from '../tree'

const plain = (text: string) => text
const actual = await import('@earendil-works/pi-coding-agent')
await mock.module('@earendil-works/pi-coding-agent', () => ({
    ...actual,
    getAgentDir,
    getSettingsListTheme: () => ({
        label: plain,
        value: plain,
        description: plain,
        cursor: '> ',
        hint: plain
    }),
    getSelectListTheme: () => ({
        selectedPrefix: plain,
        selectedText: plain,
        description: plain,
        scrollInfo: plain,
        noMatch: plain
    })
}))

const {applyChange, loadConfig} = await import('../../src/config/config')
const {version} = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as {
    version: string
}
const {dropStaleModels, panelItems, default: register} = await import('../../src/config/command')
const configPath = join(agentDir, 'pi-nop.json')

type Command = Omit<RegisteredCommand, 'name' | 'sourceInfo'>
type Panel = Component & {handleInput(data: string): void}
type Factory = (tui: unknown, theme: Theme, keybindings: unknown, done: () => void) => Panel
type Theme = {fg: (color: string, text: string) => string}

const theme: Theme = {fg: (color, text) => `${color}(${text})`}
const enter = '\r'
const down = '\x1b[B'
const escape = '\x1b'
const models = ['acme/fast', 'acme/slow']
const registerCommand = mock((_name: string, _command: Command) => undefined)
const pi = {registerCommand} as unknown as ExtensionAPI
const getAvailable = mock(() => [
    {provider: 'acme', id: 'fast'},
    {provider: 'acme', id: 'slow'}
])
const notify = mock((_message: string, _level: string) => undefined)
const custom = mock((_factory: Factory, _options: unknown) => Promise.resolve(undefined))
const makeCtx = (mode = 'tui', scopedModels: unknown[] = []) =>
    ({
        mode,
        scopedModels,
        modelRegistry: {getAvailable},
        ui: {notify, custom}
    }) as unknown as ExtensionCommandContext

const registered = (): Command => {
    registerCommand.mockClear()
    register(pi)
    expect(registerCommand).toHaveBeenCalledTimes(1)
    const [name, command] = registerCommand.mock.calls[0] as [string, Command]
    expect(name).toBe('nop-config')
    return command
}

// Runs the handler and hands back the panel it built, with the done callback captured.
const openPanel = async (ctx = makeCtx()) => {
    const done = mock(() => undefined)
    const run = registered().handler('', ctx)
    expect(custom).toHaveBeenCalledTimes(1)
    const [factory, options] = custom.mock.calls[0] as [Factory, unknown]
    expect(options).toEqual({overlay: true})
    return {panel: factory(undefined, theme, undefined, done), done, run}
}
useAgentDir()

beforeEach(() => {
    for (const path of [configPath, `${configPath}.broken`, `${configPath}.broken-2`])
        rmSync(path, {force: true, recursive: true})
    notify.mockClear()
    custom.mockClear()
    getAvailable.mockClear()
})

afterAll(() => {
    mock.restore()
})

describe('panelItems', () => {
    test('builds a painted header, a model and a thinking row per tool, then the engine', () => {
        const items = panelItems(
            {'subagent-fetch': {model: 'acme/slow', thinkingLevel: 'high'}},
            models,
            text => `<${text}>`
        )
        expect(items.map(item => [item.id, item.label, item.currentValue])).toEqual([
            ['header:subagent', '<SUBAGENT>', ''],
            ['subagent.model', 'model', 'inherit'],
            ['subagent.thinkingLevel', 'thinking', 'inherit'],
            ['gap:subagent-fetch', '', ''],
            ['header:subagent-fetch', '<SUBAGENT-FETCH>', ''],
            ['subagent-fetch.model', 'model', 'acme/slow'],
            ['subagent-fetch.thinkingLevel', 'thinking', 'high'],
            ['gap:subagent-docs', '', ''],
            ['header:subagent-docs', '<SUBAGENT-DOCS>', ''],
            ['subagent-docs.model', 'model', 'inherit'],
            ['subagent-docs.thinkingLevel', 'thinking', 'inherit'],
            ['gap:subagent-work', '', ''],
            ['header:subagent-work', '<SUBAGENT-WORK>', ''],
            ['subagent-work.model', 'model', 'inherit'],
            ['subagent-work.thinkingLevel', 'thinking', 'inherit'],
            ['gap:web-search', '', ''],
            ['header:web-search', '<WEB-SEARCH>', ''],
            ['web-search.engine', 'engine', 'exa'],
            ['gap:concurrency', '', ''],
            ['header:concurrency', '<CONCURRENCY>', ''],
            ['concurrency', 'subagents at once', 'unlimited'],
            ['gap:guards', '', ''],
            ['header:guards', '<GUARDS>', ''],
            ['staleMinutes', 'no model output for', '10'],
            ['toolCallMinutes', 'one tool call runs for', '15'],
            ['restarts', 'restarts', '2'],
            ['mainGuards', 'guard the main agent', 'on']
        ])
        expect(items[23]?.values).toEqual(['off', '5', '10', '20', '30'])
        expect(items[24]?.values).toEqual(['off', '5', '10', '15', '30'])
        expect(items[25]?.values).toEqual(['0', '1', '2', '3'])
        expect(items[26]?.values).toEqual(['on', 'off'])
        expect(items.slice(23).map(item => item.description)).toEqual([
            'Kill the run when the model sends nothing for this long. Includes the time a local '
                + 'model spends reading a long prompt.',
            'Kill the run when a single read, grep, find or ls does not return in this time. For the '
                + 'main agent and subagent-work: stop a shell command that has no timeout of its own.',
            'How many times a run goes again: after a kill, with a hint about what went wrong, or '
                + 'after an answer is sent back: by /plan for a goal or steps, by subagent-fetch, '
                + 'subagent-docs and subagent-review for evidence not in the source. 0 keeps the '
                + 'guards, fails on the first kill and sends nothing back. For the main agent: how '
                + 'many notes it gets per message you send.',
            'Stop the main agent when it makes the same call again and again, writes the same text '
                + 'over and over, or ends with no answer. Shell commands get a timeout.'
        ])
        expect(
            panelItems(
                {staleMinutes: 'off', toolCallMinutes: 5, restarts: 0, mainGuards: 'off'},
                models
            )
                .slice(23)
                .map(item => item.currentValue)
        ).toEqual(['off', '5', '0', 'off'])
        expect(items[17]?.values).toEqual(['exa', 'brave', 'ddg'])
        expect(items[20]?.values).toEqual(['unlimited', '1', '2', '3', '4'])
        expect(panelItems({concurrency: 3}, models)[20]?.currentValue).toBe('3')
        expect(panelItems({'web-search': {engine: 'ddg'}}, models)[17]?.currentValue).toBe('ddg')
        expect(panelItems({}, models)[0]?.label).toBe('SUBAGENT')
        expect(items[2]?.values).toEqual([
            'inherit',
            'off',
            'minimal',
            'low',
            'medium',
            'high',
            'xhigh',
            'max'
        ])
        expect(items[1]?.values).toBeUndefined()
        expect(items[2]?.submenu).toBeUndefined()
    })

    test('the model submenu opens on inherit, or on inherit when the current model is not offered', () => {
        const [, row] = panelItems({subagent: {model: 'acme/gone'}}, models)
        const done = mock((_value?: string) => undefined)
        const onInherit = row?.submenu?.('inherit', done) as Panel
        expect(onInherit.render(40)[0]).toContain('inherit')
        onInherit.handleInput(enter)
        expect(done).toHaveBeenLastCalledWith('inherit')

        const onGone = row?.submenu?.('acme/gone', done) as Panel
        onGone.handleInput(enter)
        expect(done).toHaveBeenLastCalledWith('inherit')
    })

    test('the model submenu lists inherit and every model, opened on the current one', () => {
        const [, row] = panelItems({subagent: {model: 'acme/slow'}}, models)
        const done = mock((_value?: string) => undefined)
        const list = row?.submenu?.('acme/slow', done) as Panel
        expect(list.render(40).join('\n')).toContain('acme/slow')
        list.handleInput(enter)
        expect(done).toHaveBeenCalledWith('acme/slow')

        list.handleInput(down)
        list.handleInput(enter)
        expect(done).toHaveBeenLastCalledWith('inherit')

        list.handleInput(escape)
        expect(done).toHaveBeenLastCalledWith()
    })
})

describe('applyChange', () => {
    test('sets a field and leaves the other tool alone', () => {
        const config = {subagent: {thinkingLevel: 'low'}} as const
        expect(applyChange(config, 'subagent-fetch.model', 'acme/fast')).toEqual({
            subagent: {thinkingLevel: 'low'},
            'subagent-fetch': {model: 'acme/fast'}
        })
        expect(applyChange(config, 'subagent.model', 'acme/fast')).toEqual({
            subagent: {thinkingLevel: 'low', model: 'acme/fast'}
        })
    })

    test('sets a thinking level on a tool with no entry', () => {
        expect(applyChange({}, 'subagent.thinkingLevel', 'high')).toEqual({
            subagent: {thinkingLevel: 'high'}
        })
    })

    test('re-setting the same value or inheriting an unset field changes nothing', () => {
        const config = {subagent: {model: 'acme/fast'}, 'subagent-fetch': {model: 'acme/slow'}}
        expect(applyChange(config, 'subagent.model', 'acme/fast')).toEqual(config)
        expect(applyChange(config, 'subagent.thinkingLevel', 'inherit')).toEqual(config)
        expect(applyChange(config, 'subagent-fetch.thinkingLevel', 'inherit')).toEqual(config)
        expect(applyChange(config, 'subagent.model', 'inherit')).toEqual({
            'subagent-fetch': {model: 'acme/slow'}
        })
    })

    test('sets the search engine and keeps the tools', () => {
        const config = {subagent: {model: 'acme/fast'}} as const
        expect(applyChange(config, 'web-search.engine', 'brave')).toEqual({
            ...config,
            'web-search': {engine: 'brave'}
        })
        expect(() => applyChange(config, 'web-search.engine', 'bing')).toThrow('Parse')
    })

    test('sets the concurrency and unlimited drops it', () => {
        const config = {subagent: {model: 'acme/fast'}} as const
        expect(applyChange(config, 'concurrency', '2')).toEqual({...config, concurrency: 2})
        expect(applyChange({...config, concurrency: 2}, 'concurrency', 'unlimited')).toEqual(config)
        expect(applyChange(config, 'concurrency', 'unlimited')).toEqual(config)
        expect(() => applyChange(config, 'concurrency', '9')).toThrow('Parse')
    })

    test('sets a guard level, off included, and rejects a level off the list', () => {
        const config = {concurrency: 2} as const
        expect(applyChange(config, 'staleMinutes', 'off')).toEqual({...config, staleMinutes: 'off'})
        expect(applyChange(config, 'staleMinutes', '20')).toEqual({...config, staleMinutes: 20})
        expect(applyChange({...config, staleMinutes: 20}, 'staleMinutes', '10')).toEqual(config)
        expect(applyChange(config, 'toolCallMinutes', '5')).toEqual({
            ...config,
            toolCallMinutes: 5
        })
        expect(applyChange(config, 'restarts', '0')).toEqual({...config, restarts: 0})
        expect(() => applyChange(config, 'staleMinutes', '7')).toThrow('Parse')
        expect(() => applyChange(config, 'restarts', 'off')).toThrow('Parse')
    })

    test('inherit clears the field and drops an emptied tool', () => {
        const config = {subagent: {model: 'acme/fast', thinkingLevel: 'low'}} as const
        expect(applyChange(config, 'subagent.model', 'inherit')).toEqual({
            subagent: {thinkingLevel: 'low'}
        })
        expect(applyChange({subagent: {model: 'acme/fast'}}, 'subagent.model', 'inherit')).toEqual(
            {}
        )
        expect(applyChange({}, 'subagent.model', 'inherit')).toEqual({})
    })
})

describe('dropStaleModels', () => {
    test('drops a model that is not offered and keeps the rest', () => {
        expect(
            dropStaleModels(
                {
                    subagent: {model: 'acme/gone', thinkingLevel: 'low'},
                    'subagent-fetch': {model: 'acme/fast'}
                },
                models
            )
        ).toEqual({subagent: {thinkingLevel: 'low'}, 'subagent-fetch': {model: 'acme/fast'}})
        expect(dropStaleModels({subagent: {thinkingLevel: 'low'}}, models)).toEqual({
            subagent: {thinkingLevel: 'low'}
        })
        expect(
            dropStaleModels(
                {subagent: {model: 'acme/fast'}, 'subagent-fetch': {model: 'acme/gone'}},
                models
            )
        ).toEqual({subagent: {model: 'acme/fast'}})
        expect(
            dropStaleModels(
                {subagent: {model: 'acme/gone'}, 'subagent-fetch': {model: 'x/y'}},
                models
            )
        ).toEqual({})
    })

    test('leaves every model alone when none is available', () => {
        const config = {subagent: {model: 'acme/gone'}, 'subagent-fetch': {model: 'x/y'}}
        expect(dropStaleModels(config, [])).toEqual(config)
    })
})

describe('nop-config command', () => {
    test('describes itself', () => {
        expect(registered().description).toBe(
            'Choose the model and thinking level for each subagent tool, the web search engine, '
                + 'how many subagents run at once, and the guards that stop a stuck run'
        )
    })

    test('outside the tui it prints the current values and opens nothing', async () => {
        writeFileSync(configPath, '{"subagent":{"model":"acme/fast"}}')

        await registered().handler('', makeCtx('rpc'))

        expect(custom).not.toHaveBeenCalled()
        expect(notify).toHaveBeenCalledWith(
            'subagent.model: acme/fast\n'
                + 'subagent.thinkingLevel: inherit\n'
                + 'subagent-fetch.model: inherit\n'
                + 'subagent-fetch.thinkingLevel: inherit\n'
                + 'subagent-docs.model: inherit\n'
                + 'subagent-docs.thinkingLevel: inherit\n'
                + 'subagent-work.model: inherit\n'
                + 'subagent-work.thinkingLevel: inherit\n'
                + 'web-search.engine: exa\n'
                + 'concurrency: unlimited\n'
                + 'staleMinutes: 10\n'
                + 'toolCallMinutes: 15\n'
                + 'restarts: 2\n'
                + 'mainGuards: on',
            'info'
        )
    })

    test('outside the tui a broken file warns and prints inherit for every row', async () => {
        writeFileSync(configPath, 'nope')

        await registered().handler('', makeCtx('rpc'))

        expect(notify.mock.calls.map(([, level]) => level)).toEqual(['warning', 'info'])
        expect(notify.mock.calls[0]?.[0]).toEndWith('until it is fixed. Fix the file by hand.')
        expect(notify.mock.calls[1]?.[0]).toBe(
            'subagent.model: inherit\n'
                + 'subagent.thinkingLevel: inherit\n'
                + 'subagent-fetch.model: inherit\n'
                + 'subagent-fetch.thinkingLevel: inherit\n'
                + 'subagent-docs.model: inherit\n'
                + 'subagent-docs.thinkingLevel: inherit\n'
                + 'subagent-work.model: inherit\n'
                + 'subagent-work.thinkingLevel: inherit\n'
                + 'web-search.engine: exa\n'
                + 'concurrency: unlimited\n'
                + 'staleMinutes: 10\n'
                + 'toolCallMinutes: 15\n'
                + 'restarts: 2\n'
                + 'mainGuards: on'
        )
    })

    test('outside the tui a stale model prints as inherit and the file is left alone', async () => {
        writeFileSync(configPath, '{"subagent":{"model":"acme/gone"}}')

        await registered().handler('', makeCtx('rpc'))

        expect(notify.mock.calls[0]?.[0]).toStartWith('subagent.model: inherit')
        expect(loadConfig()).toEqual({subagent: {model: 'acme/gone'}})
    })

    test('opens the panel as an overlay and saves each thinking change at once', async () => {
        const {panel, done, run} = await openPanel()
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'off'}})

        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'minimal'}})
        expect(panel.render(60).join('\n')).toContain('minimal')

        expect(panel.render(60)[0]).toBe(
            `border(╭─)accent( pi-nop v${version} )border(${'─'.repeat(47 - version.length)}╮)`
        )
        panel.handleInput(escape)
        expect(done).toHaveBeenCalledTimes(1)
        await run
    })

    test('the model row opens a list, picking saves and cancelling does not', async () => {
        const {panel} = await openPanel()
        panel.handleInput(enter)
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {model: 'acme/fast'}})

        panel.handleInput(enter)
        panel.handleInput(down)
        panel.handleInput(escape)
        expect(loadConfig()).toEqual({subagent: {model: 'acme/fast'}})
    })

    test('warns once, opens empty, and keeps the broken file aside on the first save', async () => {
        writeFileSync(configPath, 'nope')

        const {panel} = await openPanel()
        expect(notify).toHaveBeenCalledTimes(1)
        expect(notify).toHaveBeenCalledWith(
            `pi-nop config ${configPath} is broken: not valid JSON. Every pi-nop setting uses its `
                + 'default until it is fixed. Change a setting here to copy it aside and start fresh.',
            'warning'
        )
        expect(panel.render(60).join('\n')).not.toContain('nope')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'off'}})
        expect(readFileSync(`${configPath}.broken`, 'utf8')).toBe('nope')
        expect(notify).toHaveBeenLastCalledWith(
            `Saved the broken pi-nop config as ${configPath}.broken`,
            'info'
        )
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(readFileSync(`${configPath}.broken`, 'utf8')).toBe('nope')
    })

    test('a broken config that is a symlink stays a link, and its target gets the save', async () => {
        const target = join(tempTree({'pi-nop.json': 'nope'}), 'pi-nop.json')
        symlinkSync(target, configPath)

        const {panel} = await openPanel()
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(lstatSync(configPath).isSymbolicLink()).toBe(true)
        expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({subagent: {thinkingLevel: 'off'}})
        expect(readFileSync(`${configPath}.broken`, 'utf8')).toBe('nope')
    })

    test('a file saved with a byte order mark reads as JSON', () => {
        writeFileSync(configPath, '\uFEFF{"concurrency":1}')
        expect(loadConfig()).toEqual({concurrency: 1})
    })

    test('a second broken file is kept beside the first, not over it', async () => {
        writeFileSync(`${configPath}.broken`, 'first')
        writeFileSync(configPath, 'second')

        const {panel} = await openPanel()
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(readFileSync(`${configPath}.broken`, 'utf8')).toBe('first')
        expect(readFileSync(`${configPath}.broken-2`, 'utf8')).toBe('second')
    })

    test('a broken file fixed by hand while the panel is open is kept, not set aside', async () => {
        writeFileSync(configPath, 'nope')

        const {panel} = await openPanel()
        writeFileSync(configPath, '{"concurrency":1}')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({concurrency: 1, subagent: {thinkingLevel: 'off'}})
        expect(existsSync(`${configPath}.broken`)).toBe(false)
        expect(notify).toHaveBeenLastCalledWith(
            'pi-nop config changed while the panel was open; this change went into the new one. '
                + 'Reopen /nop-config to see every value.',
            'info'
        )
    })

    test('a valid file edited by hand while the panel is open keeps the edit', async () => {
        writeFileSync(configPath, '{}')

        const {panel} = await openPanel()
        writeFileSync(configPath, '{"restarts":3}')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({restarts: 3, subagent: {thinkingLevel: 'off'}})
    })

    test('a file broken while the panel is open is copied aside before the save', async () => {
        writeFileSync(configPath, '{}')

        const {panel} = await openPanel()
        writeFileSync(configPath, 'half written')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(readFileSync(`${configPath}.broken`, 'utf8')).toBe('half written')
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'off'}})
    })

    test('a broken file removed while the panel is open does not stop the save', async () => {
        writeFileSync(configPath, 'nope')

        const {panel} = await openPanel()
        rmSync(configPath)
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'off'}})
    })

    test('a file that cannot be read is not called bad JSON', async () => {
        mkdirSync(configPath)

        await registered().handler('', makeCtx('rpc'))
        expect(notify.mock.calls[0]?.[0]).toContain('is broken: not readable (EISDIR).')
    })

    test('the warning names the bad key and its value, or a key that is not a setting', async () => {
        writeFileSync(configPath, '{"subagent":{"thinkingLevel":"inherit"}}')
        await registered().handler('', makeCtx('rpc'))
        expect(notify.mock.calls[0]?.[0]).toContain(
            'is broken: subagent.thinkingLevel is "inherit".'
        )

        notify.mockClear()
        writeFileSync(configPath, '{"subagnt":{}}')
        await registered().handler('', makeCtx('rpc'))
        expect(notify.mock.calls[0]?.[0]).toContain('is broken: subagnt is not a setting.')

        notify.mockClear()
        writeFileSync(configPath, '{"subagent.model":"acme/fast"}')
        await registered().handler('', makeCtx('rpc'))
        expect(notify.mock.calls[0]?.[0]).toContain(
            'is broken: subagent.model goes nested, as {"subagent": {"model": ...}}.'
        )

        notify.mockClear()
        writeFileSync(configPath, '{"subagent":[1,2,3]}')
        await registered().handler('', makeCtx('rpc'))
        expect(notify.mock.calls[0]?.[0]).toContain('is broken: subagent is a list.')

        notify.mockClear()
        writeFileSync(configPath, '{"a/b":1}')
        await registered().handler('', makeCtx('rpc'))
        expect(notify.mock.calls[0]?.[0]).toContain('is broken: a/b is not a setting.')
    })

    test('shows a stale model as inherit and drops it on the next save', async () => {
        writeFileSync(configPath, '{"subagent":{"model":"acme/gone","thinkingLevel":"low"}}')

        const {panel} = await openPanel()
        expect(panel.render(60).join('\n')).not.toContain('acme/gone')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'medium'}})
    })

    test('offers the scoped models, but keeps a saved model that is merely out of scope', async () => {
        writeFileSync(configPath, '{"subagent-fetch":{"model":"acme/slow"}}')
        const {panel} = await openPanel(makeCtx('tui', [{model: {provider: 'scope', id: 'only'}}]))
        expect(panel.render(60).join('\n')).toContain('acme/slow')
        panel.handleInput(enter)
        expect(panel.render(60).join('\n')).toContain('scope/only')
        expect(panel.render(60).join('\n')).not.toContain('acme/slow')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({
            subagent: {model: 'scope/only'},
            'subagent-fetch': {model: 'acme/slow'}
        })
    })

    test('the engine row cycles and saves without touching the tools', async () => {
        writeFileSync(configPath, '{"subagent":{"thinkingLevel":"low"}}')

        const {panel} = await openPanel()
        for (let i = 0; i < 8; i += 1) panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({
            subagent: {thinkingLevel: 'low'},
            'web-search': {engine: 'brave'}
        })

        panel.handleInput(enter)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'low'}})
    })

    test('the concurrency row cycles through the levels and back to unlimited', async () => {
        const {panel} = await openPanel()
        for (let i = 0; i < 9; i += 1) panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({concurrency: 1})

        for (let i = 0; i < 3; i += 1) panel.handleInput(enter)
        expect(loadConfig()).toEqual({concurrency: 4})

        panel.handleInput(enter)
        expect(loadConfig()).toEqual({})
    })

    test('the guard rows cycle through their levels', async () => {
        const {panel} = await openPanel()
        for (let i = 0; i < 10; i += 1) panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({staleMinutes: 20})

        panel.handleInput(down)
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({staleMinutes: 20, restarts: 3})

        panel.handleInput(enter)
        expect(loadConfig()).toEqual({staleMinutes: 20, restarts: 0})
    })

    test('the command returns while the panel is open', async () => {
        custom.mockReturnValueOnce(new Promise(() => undefined))
        const returned = registered()
            .handler('', makeCtx())
            .then(() => true)
        const turn = new Promise(resolve => setTimeout(resolve, 0))
        expect(await Promise.race([returned, turn])).toBe(true)
    })

    test('a panel that fails to open reports it', async () => {
        custom.mockReturnValueOnce(Promise.reject(new Error('boom')))
        await registered().handler('', makeCtx())
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(notify).toHaveBeenCalledWith('Error: boom', 'error')
    })

    test('a save that fails is reported, not thrown into the panel', async () => {
        writeFileSync(configPath, '{}')

        const {panel} = await openPanel()
        chmodSync(configPath, 0o444)
        panel.handleInput(down)
        expect(() => panel.handleInput(enter)).not.toThrow()
        chmodSync(configPath, 0o644)
        expect(notify).toHaveBeenLastCalledWith(
            expect.stringContaining('pi-nop config not saved: '),
            'error'
        )
        expect(loadConfig()).toEqual({})
    })

    test('a change that was not saved is not kept, so the next save reports no outside edit', async () => {
        writeFileSync(configPath, '{}')

        const {panel} = await openPanel()
        chmodSync(configPath, 0o444)
        panel.handleInput(down)
        panel.handleInput(enter)
        chmodSync(configPath, 0o644)
        expect(panel.render(60).find(line => line.includes('> thinking'))).toContain('inherit')
        notify.mockClear()
        panel.handleInput(enter)
        expect(notify).not.toHaveBeenCalled()
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'off'}})
    })

    test('a file fixed by hand while the panel is open drops its stale models too', async () => {
        writeFileSync(configPath, 'nope')

        const {panel} = await openPanel()
        writeFileSync(configPath, '{"subagent-fetch":{"model":"acme/gone"}}')
        panel.handleInput(down)
        panel.handleInput(enter)
        expect(loadConfig()).toEqual({subagent: {thinkingLevel: 'off'}})
    })

    test('writes nothing until a row changes', async () => {
        await openPanel()

        expect(existsSync(configPath)).toBe(false)
    })
})
