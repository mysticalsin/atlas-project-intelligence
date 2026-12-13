"""ATLAS-10 / ARTEX-10: HTTPS gateway responses carry HSTS, COOP and CORP.

Reworked from Cursor #51 (header half only). No provider is called.
Values mirror deploy/cloudflare-edge/src/security-headers.js.
"""
import sys
import types
from dataclasses import replace
from urllib.parse import urlsplit

import aiohttp
import pytest
from aiohttp import web

from atlas_voice.config import Config
from atlas_voice.server import create_app

HSTS = 'max-age=63072000; includeSubDomains'
ISOLATION = ('Strict-Transport-Security', 'Cross-Origin-Opener-Policy', 'Cross-Origin-Resource-Policy')


class _Msal:
    def __init__(self, *args, **kwargs):
        pass


def _entra(origin):
    return replace(
        Config(), origin=origin, auth_mode='entra',
        tenant='11111111-1111-1111-1111-111111111111',
        client_id='22222222-2222-2222-2222-222222222222',
        client_secret='synthetic-client-secret', required_role='ATLAS.Interview')


async def _serve(app):
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, '127.0.0.1', 0)
    await site.start()
    return runner, site._server.sockets[0].getsockname()[1]


async def _get(app, origin, path='/'):
    runner, port = await _serve(app)
    client = aiohttp.ClientSession()
    try:
        async with client.get(f'http://127.0.0.1:{port}{path}', headers={'Host': urlsplit(origin).netloc}) as r:
            await r.read()
            return r.status, dict(r.headers)
    finally:
        await client.close()
        await runner.cleanup()


@pytest.mark.asyncio
@pytest.mark.parametrize('origin', ['https://atlas.example', 'https://atlas.example:8443'])
async def test_https_origin_sends_isolation_headers(origin, monkeypatch):
    monkeypatch.setitem(sys.modules, 'msal', types.SimpleNamespace(ConfidentialClientApplication=_Msal))
    status, headers = await _get(create_app(_entra(origin)), origin)
    assert status == 200
    assert headers['Strict-Transport-Security'] == HSTS
    assert headers['Cross-Origin-Opener-Policy'] == 'same-origin'
    assert headers['Cross-Origin-Resource-Policy'] == 'same-origin'
    assert headers['X-Content-Type-Options'] == 'nosniff'


@pytest.mark.asyncio
@pytest.mark.parametrize('origin', ['http://127.0.0.1:9', 'http://localhost:9'])
async def test_http_loopback_omits_isolation_headers(origin, monkeypatch):
    monkeypatch.setitem(sys.modules, 'msal', types.SimpleNamespace(ConfidentialClientApplication=_Msal))
    status, headers = await _get(create_app(_entra(origin)), origin)
    assert status == 200
    assert not [n for n in ISOLATION if n in headers]


@pytest.mark.asyncio
async def test_https_does_not_overwrite_a_handler_header(monkeypatch):
    monkeypatch.setitem(sys.modules, 'msal', types.SimpleNamespace(ConfidentialClientApplication=_Msal))
    app = create_app(_entra('https://atlas.example'))

    async def preset(request):
        response = web.Response(text='preset')
        response.headers['Strict-Transport-Security'] = 'max-age=1'
        return response

    app.router.add_get('/preset', preset)
    status, headers = await _get(app, 'https://atlas.example', '/preset')
    assert status == 200
    assert headers['Strict-Transport-Security'] == 'max-age=1'
    assert headers['Cross-Origin-Opener-Policy'] == 'same-origin'
