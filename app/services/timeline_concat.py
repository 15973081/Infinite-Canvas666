"""Join compatible, workspace-owned clips without decoding or re-encoding."""
import json
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

from fastapi import HTTPException
from app.services import media


def assemble(urls):
    ffmpeg, probe = shutil.which('ffmpeg'), shutil.which('ffprobe')
    if not ffmpeg or not probe:
        raise HTTPException(503, '顺片导出需要 FFmpeg 和 ffprobe')
    files = []
    signature = None
    for url in urls:
        path = media.output_file_from_url(url)
        if not path or not Path(path).is_file():
            raise HTTPException(404, '视频素材不在当前工作区或已移除')
        info = subprocess.run([probe, '-v', 'error', '-show_data_hash', 'sha256', '-show_entries',
            'stream=codec_type,codec_name,extradata_hash,width,height,time_base,pix_fmt,sample_rate,channels',
            '-of', 'json', path], capture_output=True, timeout=30)
        streams = json.loads(info.stdout or b'{}').get('streams', [])
        if info.returncode or not any(s.get('codec_type')=='video' for s in streams):
            raise HTTPException(422, '无法读取视频轨道')
        if signature is not None and signature != streams:
            raise HTTPException(422, '片段编码或轨道规格不同，请在剪辑台预览后使用「导出到画布」')
        signature = streams
        files.append(Path(path).resolve().as_posix())
    name = 'timeline-' + uuid.uuid4().hex + '.mp4'
    target = Path(media.output_path_for(name))
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as folder:
        manifest = Path(folder)/'clips.ffconcat'
        manifest.write_text(''.join("file '" + f.replace("'", "'\\''") + "'\n" for f in files), encoding='utf8')
        try:
            subprocess.run([ffmpeg,'-nostdin','-v','error','-f','concat','-auto_convert','0','-safe','0','-i',str(manifest),
                            '-map','0','-c','copy','-movflags','+faststart',str(target)], capture_output=True, timeout=300, check=True)
            return {'url':media.output_url_for(name),'kind':'video','name':name}
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            target.unlink(missing_ok=True)
            raise HTTPException(422, '这些片段无法无损合并，请使用剪辑台时间线导出') from exc
