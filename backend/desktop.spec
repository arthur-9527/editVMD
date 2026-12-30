# Build with Windows CPython 3.11 x64. Keep runtime tools at their real paths:
# several modules resolve data relative to __file__ and import siblings by name.
from pathlib import Path
import sys
from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, copy_metadata

root = Path(SPECPATH)
site = Path(sys.prefix) / 'Lib/site-packages'
name = 'editvmd-backend'
cli = 'claude_agent_sdk/_bundled'
runtime = 'app/text2motion_runtime'
data = [(str(site / cli / 'claude.exe'), cli),
        (str(root / 'app/ai/tools/standard_skeleton.json'), 'app/ai/tools'),
        (str(root / 'app/media/pose.png'), 'app/media'),
        (str(root / 'models/yolov8n-seg.onnx'), 'models'),
        (str(root / runtime / 'bridge.py'), runtime)]
for folder, extensions in [('tools', {'.py'}), ('server', {'.py'}),
                           ('data', {'.json', '.npz', '.npy', '.onnx', '.txt'})]:
    for path in (root / runtime / folder).rglob('*'):
        if path.is_file() and path.suffix in extensions:
            data.append((str(path), str(path.parent.relative_to(root))))
data += collect_data_files('mediapipe', includes=['modules/**/*'])
for package in ['claude-agent-sdk', 'mcp', 'pygltflib', 'onnxruntime']:
    data += copy_metadata(package)

a = Analysis([str(root / 'desktop.py')], pathex=[str(root)],
             binaries=collect_dynamic_libs('onnxruntime'), datas=data,
             hiddenimports=['sqlalchemy.dialects.sqlite', 'uvicorn.logging',
                            'uvicorn.loops.asyncio', 'uvicorn.protocols.http.h11_impl',
                            'uvicorn.lifespan.on', 'anyio._backends._asyncio',
                            'app.motion_index.extract', 'app.motion_index.service', 'app.motion_index.worker',
                            'onnxruntime', 'tokenizers', 'scipy.special', 'encodings.cp932'],
             excludes=['jax', 'jaxlib', 'torch', 'tensorflow', 'IPython', 'tkinter'])
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name=name, console=True, upx=False)
coll = COLLECT(exe, a.binaries, a.datas, name=name, upx=False)
