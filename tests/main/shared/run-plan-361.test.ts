/**
 * Issue #361 — the run plan (`src/shared/run-plan.ts`) and the renderer's
 * replay helpers (`src/renderer/lib/run-again.ts`): pure, so every rule is
 * pinned here without a DB or a mounted runner tab.
 */
import { describe, expect, it } from 'vitest'
import { buildRunPlan, parseRunPlan, runPlanIds, type RunPlan } from '../../../src/shared/run-plan'
import {
  iterationDataBlock,
  replayLabels,
  runAgainPayload,
  runPlanOnScreen,
  runPlanOrigin,
} from '../../../src/renderer/lib/run-again'
import type { RunnerExecuteOptions, RunnerReport } from '../../../src/shared/runner-types'

const FULL: RunPlan = {
  version: 1,
  suiteId: 'suite-1',
  endpointIds: ['b', 'c'],
  setupEndpointIds: ['a'],
  teardownEndpointIds: ['d'],
  environmentId: 'env-1',
  iterations: 3,
  iterationDataRows: 2,
  delay: 10,
  iterationDelay: 20,
  stopOnError: true,
  persistResponses: false,
  keepVariableValues: false,
  runPreScript: 'pre()',
  runPostScript: 'post()',
  runFailScript: 'fail()',
  folderName: 'Suite One',
  sourceLabel: 'Suite: Suite One',
}

describe('buildRunPlan / parseRunPlan', () => {
  it('a plan survives JSON and parse unchanged', () => {
    expect(parseRunPlan(JSON.stringify(FULL))).toEqual(FULL)
    expect(parseRunPlan(FULL)).toEqual(FULL)
  })

  it('never keeps the iteration data rows, only their count', () => {
    const options: RunnerExecuteOptions = {
      projectId: 'p',
      endpointIds: ['x'],
      iterationData: [{ user: 'alice', password: 's3cret-value' }],
    }
    const plan = buildRunPlan(options, { environmentId: null })
    expect(plan.iterationDataRows).toBe(1)
    expect(JSON.stringify(plan)).not.toContain('s3cret-value')
  })

  it('blank scripts and empty phase lists are left out', () => {
    const plan = buildRunPlan(
      {
        projectId: 'p',
        endpointIds: ['x'],
        setupEndpointIds: [],
        runPreScript: '   ',
      },
      { environmentId: null },
    )
    expect(plan).not.toHaveProperty('setupEndpointIds')
    expect(plan).not.toHaveProperty('runPreScript')
  })

  it.each([
    ['not JSON', '{oops'],
    ['no flow ids', { ...FULL, endpointIds: [] }],
    ['wrong version', { ...FULL, version: 2 }],
    ['iterations below 1', { ...FULL, iterations: 0 }],
    ['a non-string id', { ...FULL, endpointIds: ['a', 7] }],
    ['an empty environment id', { ...FULL, environmentId: '' }],
    ['a setting of the wrong type', { ...FULL, stopOnError: 'yes' }],
  ])('%s is not a plan', (_name, raw) => {
    expect(parseRunPlan(raw)).toBeNull()
  })

  it('runPlanIds: setup, then flow, then teardown', () => {
    expect(runPlanIds(FULL)).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('the replay (renderer helpers)', () => {
  it('the payload carries every setting of the plan, and the environment as recorded', () => {
    const payload = runAgainPayload(FULL, {
      projectId: 'p',
      workspaceId: 'w',
      runTabId: 'runner-main',
      sourceLabel: 'Suite: Suite One',
      folderName: 'Suite One',
      iterationData: [{ a: 1 }, { a: 2 }],
    })
    expect(payload).toEqual({
      projectId: 'p',
      workspaceId: 'w',
      runTabId: 'runner-main',
      endpointIds: ['b', 'c'],
      setupEndpointIds: ['a'],
      teardownEndpointIds: ['d'],
      environmentId: 'env-1',
      iterationData: [{ a: 1 }, { a: 2 }],
      runPreScript: 'pre()',
      runPostScript: 'post()',
      runFailScript: 'fail()',
      folderName: 'Suite One',
      sourceLabel: 'Suite: Suite One',
      delay: 10,
      iterationDelay: 20,
      iterations: 3,
      stopOnError: true,
      persistResponses: false,
      keepVariableValues: false,
    })
  })

  it('a run that used no environment replays with environmentId null, not the active one', () => {
    const payload = runAgainPayload(
      { ...FULL, environmentId: null },
      { projectId: 'p', sourceLabel: 'Runner' },
    )
    expect(payload.environmentId).toBeNull()
  })

  it('iteration data: blocked unless the same rows are still in memory', () => {
    expect(iterationDataBlock(FULL, undefined)).toEqual({ reason: 'dataFile' })
    expect(iterationDataBlock(FULL, [{ a: 1 }])).toEqual({ reason: 'dataFile' })
    expect(iterationDataBlock(FULL, [{ a: 1 }, { a: 2 }])).toBeNull()
    expect(iterationDataBlock({ ...FULL, iterationDataRows: undefined }, undefined)).toBeNull()
  })

  it.each([
    ['a suite run', FULL, 'Renamed', { sourceLabel: 'Suite: Renamed', folderName: 'Renamed' }],
    [
      'a scheduled suite run',
      { ...FULL, sourceLabel: 'Scheduled: Nightly', folderName: 'Nightly' },
      'Suite One',
      { sourceLabel: 'Suite: Suite One', folderName: 'Suite One' },
    ],
    [
      'an APIs folder run',
      { ...FULL, suiteId: undefined, sourceLabel: 'APIs: Users', folderName: 'Users' },
      undefined,
      { sourceLabel: 'APIs: Users', folderName: 'Users' },
    ],
    [
      'a scheduled run of APIs requests',
      { ...FULL, suiteId: undefined, sourceLabel: 'Scheduled: Old', folderName: 'Old' },
      undefined,
      { sourceLabel: 'Runner' },
    ],
  ])('labels: %s', (_name, plan, suiteName, expected) => {
    expect(replayLabels(plan, suiteName)).toEqual(expected)
  })

  it('origin: suite items reveal in Tests, everything else in APIs', () => {
    expect(runPlanOrigin(FULL)).toBe('suite')
    expect(runPlanOrigin({ ...FULL, suiteId: undefined, sourceLabel: 'APIs: X' })).toBe('apis')
    expect(runPlanOrigin({ ...FULL, suiteId: undefined, sourceLabel: 'Runner' })).toBe('runner')
  })

  it("the plan on screen: the report's, else the payload of a run that broke off, else none", () => {
    const report = { runPlan: FULL } as unknown as RunnerReport
    const payload: RunnerExecuteOptions = { projectId: 'p', endpointIds: ['z'] }
    expect(runPlanOnScreen(report, payload)).toEqual(FULL)
    const fromPayload = runPlanOnScreen(null, payload)
    expect(fromPayload?.endpointIds).toEqual(['z'])
    // The payload named no environment: the replay does not name one either.
    expect(fromPayload).not.toHaveProperty('environmentId')
    expect(runPlanOnScreen(null, null)).toBeNull()
    expect(runPlanOnScreen({ runPlan: { version: 1 } } as unknown as RunnerReport, null)).toBeNull()
  })
})
