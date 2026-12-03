import subprocess
from pathlib import Path

import pytest
from app.services import timeline_concat
from app.services.canvas_agent import text_reply


@pytest.mark.parametrize('content,finish', [(' ', 'stop'), ('���','stop'), ('正在安排','length'), ('{"tool":','stop')])
def test_incomplete_planning_reply(content, finish):
    with pytest.raises(ValueError):
        text_reply({'message':{'content':content},'finish_reason':finish},content)


def test_five_twelve_second_clips_copy_to_one_minute(tmp_path, monkeypatch):
    source=tmp_path/'source.mp4'
    subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','color=size=64x64:rate=5','-f','lavfi','-i',
                    'anullsrc','-t','12','-c:v','libx264','-c:a','aac',str(source)],check=True)
    monkeypatch.setattr(timeline_concat.media,'output_file_from_url',lambda url:str(source))
    monkeypatch.setattr(timeline_concat.media,'output_path_for',lambda name:str(tmp_path/name))
    monkeypatch.setattr(timeline_concat.media,'output_url_for',lambda name:name)
    result=timeline_concat.assemble(['clip']*5)
    target=tmp_path/result['url']
    duration=float(subprocess.check_output(['ffprobe','-v','error','-show_entries','format=duration','-of','csv=p=0',target]))
    assert 60<=duration<60.1
    def video_packets(path):
        return subprocess.check_output(['ffprobe','-v','error','-select_streams','v','-show_packets','-show_entries',
                                        'packet=data_hash','-show_data_hash','sha256','-of','csv=p=0',path]).splitlines()
    assert video_packets(target)==video_packets(source)*5
