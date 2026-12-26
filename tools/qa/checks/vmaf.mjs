// 北冥 QA · CPU libvmaf 检查包装器（VMAF-NEG / CAMBI / CIEDE2000）。
// 导出标准证据采集接口与 QA 检查结果对象；缺 vmaf/libvmaf 环境时严格返回 skipped + passed: null（防假绿）。
import { DEFAULT_N_SUBSAMPLE, DEFAULT_VMAF_MODEL, DEFAULT_VMAF_THRESHOLDS, runCpuLibvmaf } from '../lib/vmaf.mjs';

export { DEFAULT_N_SUBSAMPLE, DEFAULT_VMAF_MODEL, DEFAULT_VMAF_THRESHOLDS };

/** 采集标准结构化 CPU libvmaf 证据对象（供商仓与 CI 证据包直接复用）。 */
export const collectVmafEvidence = (options = {}) => runCpuLibvmaf(options);

/** 运行 CPU libvmaf 检查并返回 { check, evidence }。 */
export async function runVmafCheck(options = {}) {
  const evidence = await collectVmafEvidence(options);
  const { thresholds: t } = evidence;
  const expected = `VMAF-NEG ≥ ${t.vmafNegMin}、CAMBI ≤ ${t.cambiMax}、CIEDE2000 ≥ ${t.ciede2000Min} dB`;
  const findings = [];
  let status = 'skipped';
  let value = '环境缺少 CPU libvmaf / vmaf，已跳过（未计为通过）';
  let message = evidence.reason || value;

  if (evidence.status === 'measured') {
    status = evidence.passed ? 'pass' : 'fail';
    value = `VMAF-NEG ${evidence.vmafNeg.toFixed(2)}，CAMBI 峰值 ${evidence.cambiMax.toFixed(2)}，CIEDE2000 ${evidence.ciede2000Drift.toFixed(2)} dB`;
    message = evidence.passed ? null : evidence.issues.join('；');
    for (const issue of evidence.issues) findings.push({ key: 'vmaf.threshold', status: 'fail', message: issue });
  } else if (evidence.status === 'failed') {
    status = 'fail';
    value = 'CPU libvmaf 执行或输入校验失败';
    findings.push({ key: 'vmaf.error', status: 'fail', message });
  } else {
    findings.push({ key: 'vmaf.skipped', status: 'skipped', message });
  }

  return {
    evidence,
    check: {
      id: 'vmaf.cpu',
      group: 'vmaf',
      title: 'CPU libvmaf 画质回归（VMAF-NEG / CAMBI / CIEDE2000）',
      severity: 'soft',
      status, value, expected, evidence, findings, message,
      hint: evidence.status === 'skipped'
        ? '安装带 --enable-libvmaf 的 CPU FFmpeg（或独立 vmaf CLI）后重跑'
        : evidence.status === 'measured' && !evidence.passed ? '检查码率、量化梯度（色带）或色彩管线（色偏）后再重跑' : null,
    },
  };
}
