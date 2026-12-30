"""Windows desktop entry point. Never run a second Python interpreter."""
from __future__ import annotations

import argparse
import asyncio
import multiprocessing
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def self_test(root: Path, samples: list[Path]) -> None:
    import math
    import cv2
    from app.ai.dimensions import YOULA
    import mediapipe as mp
    import numpy as np
    from claude_agent_sdk import ClaudeSDKClient
    from app.ai.options import build_options, sdk_available
    from app.ai.session import AISession
    from app.config import settings
    from app.db import init_db
    from app.local_motion import generate_motion_vmd, reachable
    from app.main import app
    from app.media import glb2vmd, pipeline
    from app.media.contact_sheet import create_contact_sheets
    from app.vmd_meta import parse_vmd_meta

    init_db()
    if not (app.routes and reachable() and settings.pose_path.is_file() and sdk_available()):
        raise RuntimeError('Missing desktop runtime resources')
    for key in ('centerHeight', 'legLength', 'footIkWidth'):
        value = YOULA.get(key, 0)
        if not math.isfinite(value) or value <= 0:
            raise RuntimeError(f'Invalid standard_skeleton.json: missing or invalid {key}')
    print('Youla dimensions OK:', YOULA)
    glb2vmd.require_converter()
    cli = Path(sys._MEIPASS) / 'claude_agent_sdk' / '_bundled' / 'claude.exe'
    subprocess.run([str(cli), '--version'], check=True, timeout=30, cwd=root)

    async def handshake():
        # Temporary config, no user credentials and no model query.
        settings.ai_base_url = 'http://127.0.0.1:1'
        settings.ai_model = 'test'
        settings.ai_api_key = 'test'
        async def discard(*args, **kwargs):
            pass
        session = AISession('0' * 32, broadcast=discard)
        session.cwd.mkdir(parents=True, exist_ok=True)
        servers = session._build_mcp_servers()
        if not servers:
            raise RuntimeError('Missing editor MCP server')
        options = build_options(cwd=session.cwd, mcp_servers=servers,
                                extra_allowed_tools=session._mcp_allowed_tools())
        options.env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] = '1'
        async with asyncio.timeout(30), ClaudeSDKClient(options):
            print('Claude SDK handshake OK')

    asyncio.run(handshake())
    with mp.solutions.pose.Pose(static_image_mode=True, model_complexity=1) as pose, \
            mp.solutions.face_mesh.FaceMesh(static_image_mode=True, refine_landmarks=True) as face:
        image = np.zeros((128, 128, 3), dtype=np.uint8)
        pose.process(image)
        face.process(image)
    video = root / 'codec.mp4'
    writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*'mp4v'), 30, (128, 128))
    try:
        if not writer.isOpened():
            raise RuntimeError('MP4 encoder unavailable')
        for _ in range(10):
            writer.write(image)
    finally:
        writer.release()
    create_contact_sheets(video)
    motion = generate_motion_vmd('挥手')
    if not parse_vmd_meta(motion['vmd_bytes'])['bone_count']:
        raise RuntimeError('Text-to-motion returned no bones')
    if samples:
        video, glb, pmx = samples
        print(create_contact_sheets(video)['media'])
        result = root / 'capture.vmd'
        glb2vmd.convert(glb, result, pmx)
        data = pipeline._finish_capture(result.read_bytes(), video, pmx, None)
        meta = parse_vmd_meta(data)
        if not meta['bone_count']:
            raise RuntimeError('No captured bones')
        print('Capture:', meta, 'tracks:', len({data[i:i+15] for i in range(54, 54 + 111 * meta['bone_count'], 111)}))
    # 新版能力自检：旧构建缓存可能缺 service/worker 与六个 L1 工具，逐项验证后打印唯一标记。
    from app.ai.tools import server
    from app.motion_index import references, service, worker
    six = {'get_motion_index_status', 'list_storage_vmd', 'inspect_storage_vmd',
           'view_storage_motion', 'reanalyze_storage_vmd', 'update_storage_vmd_info'}
    specs = {name: fields for name, _, fields in server.TOOL_SPECS}
    missing = six - specs.keys()
    if missing:
        raise RuntimeError(f'Missing motion index tools in TOOL_SPECS: {sorted(missing)}')
    absent = {f'mcp__{server.MCP_SERVER_NAME}__{name}' for name in six} - set(server.mcp_tool_names())
    if absent:
        raise RuntimeError(f'mcp_tool_names missing motion index tools: {sorted(absent)}')
    for name in sorted(six):
        server._tool_schema(name, specs[name])
    print('L1_DUAL_REFERENCE_OK')
    print('editVMD backend self-test OK')


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8200)
    parser.add_argument('--self-test', action='store_true')
    parser.add_argument('--samples', type=Path, nargs=3, metavar=('VIDEO', 'GLB', 'PMX'))
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stderr):
        if stream is not None:
            stream.reconfigure(encoding='utf-8', errors='replace')
    os.environ['EDITVMD_DESKTOP'] = '1'
    os.environ['EDITVMD_MOCAP_MODE'] = 'online'
    os.environ['EDITVMD_POSE_PATH'] = str(Path(__file__).parent / 'app/media/pose.png')
    if args.self_test:
        with tempfile.TemporaryDirectory(prefix='editvmd-test-') as tmp:
            root = Path(tmp)
            os.environ.update(EDITVMD_DATABASE_URL='sqlite:///:memory:', EDITVMD_STORAGE=tmp,
                              EDITVMD_AI_WORKDIR=str(root / 'ai'), CLAUDE_CONFIG_DIR=str(root / 'cli'))
            os.environ['T2M_OUTPUT_DIR'] = str(root / 'output')
            self_test(root, args.samples)
        return
    if not os.environ.get('EDITVMD_DATABASE_URL', '').startswith('sqlite:///') or not os.environ.get('EDITVMD_STORAGE'):
        parser.error('Start the backend from editVMD')
    # The runtime creates its output directory on import, even for in-memory exports.
    os.environ['T2M_OUTPUT_DIR'] = str(Path(os.environ['EDITVMD_STORAGE']) / 'motion_output')
    import logging
    import uvicorn
    from app.desktop_log import OperationLog, RequestLog, event
    event('loading_app', port=args.port)
    from app.main import app
    logging.getLogger().addHandler(OperationLog())
    from app.ai.options import cli_settings
    try:
        if cli_settings():
            event('cli_config_ready')
    except RuntimeError:
        # A broken AI configuration must not prevent offline editing.
        event('cli_config_error')
    app.add_middleware(RequestLog)
    event('starting_server', port=args.port)
    uvicorn.run(app, host='127.0.0.1', port=args.port, loop='asyncio', http='h11', ws='none', access_log=False)


if __name__ == '__main__':
    multiprocessing.freeze_support()
    main()
