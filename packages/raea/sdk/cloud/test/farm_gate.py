# The farm API's volume gate (deploy/modal/farm.py's Gate, cut from the file as it is) against a stand-in volume:
# python3 test/farm_gate.py from sdk/cloud. 12-04: a reload starved behind uploads lost a finished cut (GET out: 408).
import asyncio
import contextlib
import os
import sys
import textwrap

src = open(sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "deploy", "modal", "farm.py")).read()
a = src.index("    class Gate:\n")
b = src.index("    gate = Gate()\n")
code = textwrap.dedent(src[a:b])


class Vol:
    def __init__(self):
        self.reloads = 0

    async def _reload(self):
        await asyncio.sleep(0.05)
        self.reloads += 1

    class _R:
        def __init__(self, v):
            self.v = v

        async def aio(self):
            await self.v._reload()

    @property
    def reload(self):
        return Vol._R(self)


async def main():
    vol = Vol()
    ns = {"asyncio": asyncio, "contextlib": contextlib, "vol": vol}
    exec(code, ns)
    Gate = ns["Gate"]

    # 1. users that overlap without a break (each 0.2 s, a new one every 0.1 s) for 3 s: a reload still happens quickly
    g = Gate()
    stop = False

    async def user():
        async with g.use():
            await asyncio.sleep(0.2)

    async def stream():
        tasks = []
        while not stop:
            tasks.append(asyncio.create_task(user()))
            await asyncio.sleep(0.1)
        await asyncio.gather(*tasks)

    s = asyncio.create_task(stream())
    await asyncio.sleep(0.3)
    t0 = asyncio.get_running_loop().time()
    ok = await g.reload(within=2)
    took = asyncio.get_running_loop().time() - t0
    stop = True
    await s
    assert ok, "a reload behind a stream of users gave up"
    assert took < 0.6, f"a reload behind a stream of users took {took:.2f} s"
    print(f"ok: a reload behind a stream of users in {took:.2f} s")

    # 2. ten reloads asked at once share: fewer volume reloads than asks, and all True
    g = Gate()
    before = vol.reloads
    rs = await asyncio.gather(*[g.reload() for _ in range(10)])
    assert all(rs)
    n = vol.reloads - before
    assert n <= 2, f"10 asks made {n} reloads"
    print(f"ok: 10 reloads asked together made {n} volume reload(s)")

    # 3. a user that holds the volume past the limit: the reload gives up (False), and the gate still works after
    g = Gate()

    async def long_user():
        async with g.use():
            await asyncio.sleep(0.5)

    lu = asyncio.create_task(long_user())
    await asyncio.sleep(0.05)
    assert await g.reload(within=0.2) is False
    await lu
    async with g.use():
        pass
    assert await g.reload(within=1) is True
    print("ok: a wait past its limit gives up, and the gate is usable after")

    # 4. wait=False while a reload is waiting: skipped
    g = Gate()
    lu = asyncio.create_task(long_user())
    await asyncio.sleep(0.05)
    w = asyncio.create_task(g.reload())
    await asyncio.sleep(0.05)
    assert await g.reload(wait=False) is False
    await lu
    assert await w is True
    print("ok: wait=False skips while a reload waits")


asyncio.run(main())
