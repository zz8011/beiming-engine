export async function postBinaryFrame(url, data) {
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/octet-stream' },
    body: data,
  });
  if (!response.ok) throw new Error(`二进制帧发送失败（HTTP ${response.status}）：${await response.text()}`);
}
