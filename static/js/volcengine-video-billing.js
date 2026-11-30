/* Shared presentation of server-side Ark accounting; never estimate tokens here. */
(function(root){
    const copy = value => JSON.parse(JSON.stringify(value));
    function isProvider(provider){
        return provider?.id === 'volcengine' || provider?.protocol === 'volcengine';
    }
    function family(model){
        const match = String(model || '').toLowerCase().replaceAll('.', '-').match(/^(?:doubao-)?seedance-(2-5|2-0)(-fast|-mini)?(?:-\d{6})?$/);
        return match ? `seedance-${match[1]}${match[2] || ''}` : '';
    }
    function metadata(result={}){
        if(!result.video_info) return {};
        return {usage:copy(result.usage || {}), video_info:copy(result.video_info)};
    }
    function details(log={}){
        const info = log.video_info || {};
        const usage = log.usage || {};
        if(!log.video_info) return [];
        return [info.model || info.requested_model,
            info.resolution, info.ratio,
            Number(info.duration) > 0 ? `${info.duration}秒` : '',
            Number(info.framespersecond) > 0 ? `${info.framespersecond}fps` : '',
            typeof info.has_video_input === 'boolean' ? (info.has_video_input ? '含视频输入' : '无视频输入') : '',
            Number.isSafeInteger(usage.completion_tokens) ? `${usage.completion_tokens.toLocaleString('zh-CN')} tokens` : 'token待返回',
        ].filter(Boolean);
    }
    root.VolcengineVideoBilling = {isProvider, family, metadata, details};
})(typeof window === 'undefined' ? globalThis : window);
