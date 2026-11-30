"""Function declarations for the smart canvas storyboard planner."""


def tools():
    string = {'type': 'string'}
    index = {'type': 'integer', 'minimum': 0}
    ids = {'type': 'array', 'items': string}
    params = {'type': 'object', 'properties': {'aspect_ratio': string, 'duration': {'type': 'integer', 'minimum': 1}}}
    specs = [
        ('create_node', '新建分镜节点，同一镜头使用相同泳道。', dict(temp_id=string, type={'enum': ['text', 'image', 'video'], 'type': 'string'}, title=string, prompt=string, lane_row=index, stage_col=index, model_id=string, params=params), ['temp_id','type','title','prompt','lane_row','stage_col']),
        ('connect_nodes', '连接节点，可使用本轮临时 ID。', dict(source_id=string, target_id=string, source_port=string, target_port={'enum':['prompt','image_ref','start_frame','end_frame'],'type':'string'}), ['source_id','target_id','source_port','target_port']),
        ('update_node', '修改先前建立的分镜，可请求重新执行。', dict(node_id=string, prompt=string, params=params, reset_status={'type':'boolean'}), ['node_id']),
        ('inspect_node_result', '查看已有分镜的状态与产物。', dict(node_id=string), ['node_id']),
        ('batch_run_subgraph', '计划执行从根到目标的分镜子图。执行权限由侧栏决定。', dict(root_node_ids=ids,target_node_ids=ids,auto_confirm={'type':'boolean'}), ['root_node_ids','target_node_ids'])
    ]
    return [{'type':'function', 'function':{'name':name,'description':description,
             'parameters':{'type':'object','properties':props,'required':required,'additionalProperties':False}}}
            for name,description,props,required in specs]
