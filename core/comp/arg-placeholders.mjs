// 交付运行记录的参数脱敏：绝对路径换成占位符，run.json 不带本机路径、同样的输入逐位相同。
// 纯字符串运算：Windows 与 POSIX 两种分隔符都要替换，占位符本身统一成 POSIX 写法。

/** 参数里的绝对路径换成占位符（subst 是 [原路径, 占位符] 对，按调用方给的次序替换） */
export function placeholders(args, map) {
  return args.map((a) => {
    let s = String(a);
    for (const [from, to] of map) {
      if (!from) continue;
      s = s.split(from).join(to);
      const posixFrom = from.replace(/\\/g, '/');
      if (posixFrom !== from) s = s.split(posixFrom).join(to);
      const winFrom = from.replace(/\//g, '\\');
      if (winFrom !== from) s = s.split(winFrom).join(to);
    }
    if (/(?:^|=)(?:<work>|<out>|<script>|<events>)/.test(s)) {
      s = s.replace(/\\/g, '/');
    }
    return s;
  });
}

