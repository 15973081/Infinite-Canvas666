from canvas_source import read_canvas_source, canvas_function_source
from pathlib import Path
import subprocess
import unittest


SMART_CANVAS_JS = Path(__file__).parents[1] / "static" / "js" / "smart-canvas.js"


def _source_between(source: str, start: str, end: str) -> str:
    start_index = source.index(start)
    return source[start_index : source.index(end, start_index)]


class SmartCanvasVideoResumeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = read_canvas_source(SMART_CANVAS_JS)

    def test_video_submission_returns_a_background_task_id(self):
        submit = canvas_function_source(self.source, "submitSmartVideoTask")
        script = """
const assert = require('node:assert/strict');
const window = {}, canvasId = 'canvas-test', uid = prefix => prefix + '_1';
let calls = 0;
async function fetch(url, request) {
    calls++;
    assert.equal(url, '/api/canvas-video-tasks');
    assert.equal(request.method, 'POST');
    const payload = JSON.parse(request.body);
    assert.deepEqual(payload, {model:'video', client_task_id:'canvas_vid_1', canvas_id:canvasId});
    return {ok:true, json:async () => ({task_id:payload.client_task_id})};
}
"""
        script += submit + """
(async () => {
    const pending = await submitSmartVideoTask({model:'video'});
    assert.deepEqual(pending.taskIds, ['canvas_vid_1']);
    assert.deepEqual(await pending.submission, {task_id:pending.taskIds[0]});
    assert.equal(calls, 1);
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
        subprocess.run(["node", "-"], input=script, text=True, check=True)

    def test_pending_task_is_saved_before_polling(self):
        queue_task = _source_between(
            self.source,
            "async function queueAndResumeSmartApiTasks(",
            "function smartPendingTaskRun(",
        )

        self.assertIn("node.pendingTasks = taskIds.map", queue_task)
        self.assertIn("kind,", queue_task)
        self.assertLess(queue_task.index("await saveCanvas()"), queue_task.index("await resumeSmartPendingNode(node)"))
        self.assertLess(queue_task.index("await saveCanvas()"), queue_task.index("await taskResult.submission"))

    def test_resume_routes_video_tasks_to_the_video_endpoint(self):
        poll_task = _source_between(
            self.source,
            "async function pollSmartCanvasTask(",
            "function finalizeSmartPendingTask(",
        )
        resume_node = _source_between(
            self.source,
            "async function resumeSmartPendingNode(",
            "function resumeSmartPendingTasks(",
        )

        self.assertIn("const taskKind = ['video','audio','model'].includes(kind) ? kind : 'image'", poll_task)
        self.assertIn("`/api/canvas-${taskKind}-tasks/", poll_task)
        self.assertIn("pollSmartCanvasTask(task.taskId,kind,{inputBinding,returnRecord:Boolean(inputBinding)})", resume_node)
        self.assertIn("kind === 'video' ? resultMediaUrls(result)", resume_node)

    def test_regular_and_cascade_video_runs_persist_pending_tasks(self):
        regular_run = canvas_function_source(self.source, "runGeneration")
        cascade_step = canvas_function_source(self.source, "runCascadeStepIntoNode")

        self.assertIn("queueAndResumeSmartApiTasks(pendingNode", regular_run)
        self.assertIn("queueAndResumeSmartApiTasks(outputNode", cascade_step)
        self.assertNotIn("function runLoopRoundIntoSlot(", self.source)

    def test_pending_task_metadata_keeps_the_generating_card_visible(self):
        render_node = _source_between(
            self.source,
            "function renderSmartNodeHtml(",
            "function bindSmartNodeEvents(",
        )
        node_body = _source_between(
            self.source,
            "function nodeBodyHtml(",
            "function smartRecoverableImageTask(",
        )

        self.assertIn("const pendingCount = smartNodePendingCount(node)", render_node)
        self.assertIn("escapeHtml(state.label)", node_body)
        self.assertIn('data-task-recovery=', node_body)
        self.assertIn("if(pendingCount && imgs.length === 0)", canvas_function_source(self.source, "smartNodeMediaBodyHtml"))


if __name__ == "__main__":
    unittest.main()
