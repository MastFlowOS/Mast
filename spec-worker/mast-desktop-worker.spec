import os
from PyInstaller.utils.hooks import collect_all

spec_dir = os.path.dirname(os.path.abspath(SPEC))
root_dir = os.path.abspath(os.path.join(spec_dir, ".."))
engine_dir = os.path.join(root_dir, "mast-lead-engine")

datas = []
binaries = []
hiddenimports = [
    "service",
    "scraper.maps_scraper",
    "providers.discovery_composition",
    "providers.overpass_provider",
    "engine.acceptance",
    "engine.coordinator",
    "engine.execution_driver",
    "engine.runtime",
    "storage_backends.supabase_backend",
    "storage.early_persistent_dedup",
    "enrichment",
    "enrichment.owner_finder",
    "enrichment.owner_registries",
    "enrichment.site_crawler",
    "deep_audit",
    "local_resource_lock",
    "bs4",
    "lxml",
    "utils.perf",
    "utils.pipeline_trace",
    "utils.parsing",
    "utils.egress_guard",
    "utils.runtime",
]
tmp_ret = collect_all("playwright")
# Drop TypeScript declaration files (.d.ts) from the Playwright driver bundle;
# they are not used at runtime and bloat installer unpacking.
datas += [
    item for item in tmp_ret[0]
    if not str(item[0]).lower().endswith(".d.ts")
]
binaries += tmp_ret[1]
hiddenimports += tmp_ret[2]

a = Analysis(
    [os.path.join(engine_dir, "desktop_worker.py")],
    pathex=[engine_dir],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[os.path.join(engine_dir, "pyinstaller_hooks")],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "numpy",
        "scipy",
        "pandas",
        "matplotlib",
        "PIL",
        "Pillow",
        "tkinter",
        "_tkinter",
        "pytest",
        "_pytest",
        "IPython",
        "notebook",
        "jupyter",
    ],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='mast-desktop-worker',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='mast-desktop-worker',
)
