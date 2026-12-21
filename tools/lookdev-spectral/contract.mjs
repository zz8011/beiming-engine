// 契约失败的统一出口：code 前缀 contract. 在命令约定库里对应退出码 4（闸门不通过），库函数与 CLI 共用。
import { CliError } from '../../core/foundation/cli.mjs';

export const fail = (code, message, data) => new CliError(`contract.${code}`, message, { hint: 'tools/lookdev-spectral/README.md', data });
export const isNum = v => typeof v === 'number' && Number.isFinite(v);
