"""只在专用网络和执行套接字之间转发字节。"""

import asyncio


async def copy(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()
    writer.write_eof()


async def handle(reader, writer):
    try:
        async with asyncio.timeout(6):
            incoming, outgoing = await asyncio.open_unix_connection("/run/logic/execute.sock")
            try:
                async with asyncio.TaskGroup() as group:
                    forward = group.create_task(copy(reader, outgoing))
                    await copy(incoming, writer)
                    forward.cancel()
            finally:
                outgoing.close()
    except* OSError, TimeoutError:
        pass
    finally:
        writer.close()


async def main():
    async with await asyncio.start_server(handle, "0.0.0.0", 7071, backlog=16) as server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
