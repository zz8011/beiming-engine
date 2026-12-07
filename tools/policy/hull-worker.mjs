import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { decomposeConvexHulls, hullPolicyGroups } from '../../engine/form/hull.js';
import { hullTrainingShape } from './hull-shapes.mjs';

export function processSeed(seed, table) {
  const shape = hullTrainingShape(seed);
  if (!table) return { seed, groups: hullPolicyGroups(shape).groups };
  const off = decomposeConvexHulls(shape), on = decomposeConvexHulls(shape, { policy: table });
  return { seed, off: off.concavity, on: on.concavity, neverWorse: on.hullVolume <= off.hullVolume,
    raw: (on.policy.policyHullVolume - off.hullVolume) / off.hullVolume };
}

if (!isMainThread && parentPort && workerData?.seeds) {
  parentPort.postMessage(workerData.seeds.map(seed => processSeed(seed, workerData.table)));
}
