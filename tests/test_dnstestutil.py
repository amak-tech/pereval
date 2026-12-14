import asyncio
import errno
import unittest
from unittest.mock import patch

from dnstestutil import FakeUpstream


class FakeUpstreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_tcp_conflict_releases_udp_and_retries(self):
        loop = asyncio.get_running_loop()
        start = asyncio.start_server
        transports = []

        async def bind(*args):
            if len(transports) == 1:
                raise OSError(errno.EADDRINUSE, "TCP busy")
            return await start(*args)

        create = loop.create_datagram_endpoint

        async def track(*args, **kwargs):
            result = await create(*args, **kwargs)
            transports.append(result[0])
            return result

        with patch.object(loop, "create_datagram_endpoint", track), patch.object(asyncio, "start_server", bind):
            upstream = await FakeUpstream().start()
        try:
            self.assertEqual(len(transports), 2)
            self.assertTrue(transports[0].is_closing())
            self.assertEqual(upstream.port, upstream.udp_transport.get_extra_info("sockname")[1])
            self.assertEqual(upstream.port, upstream.tcp_server.sockets[0].getsockname()[1])
        finally:
            await upstream.stop()

    async def test_other_errors_are_not_retried(self):
        with patch.object(asyncio, "start_server", side_effect=PermissionError(errno.EACCES, "denied")) as start:
            with self.assertRaises(PermissionError):
                await FakeUpstream().start()
            start.assert_awaited_once()
