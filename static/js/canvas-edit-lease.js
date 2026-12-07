/* One page owns one private lease. Public presence never grants edit rights. */
(() => {
    'use strict';
    class CanvasEditLease {
        constructor({id, fetch:transport=window.fetch.bind(window), now=() => performance.now(), changed=() => {}}) {
            this.id = id; this.transport = transport; this.now = now; this.changed = changed;
            this.state = 'view'; this.status = null; this.token = null; this.generation = null;
            this.revision = null; this.deadline = 0; this.epoch = 0; this.tail = Promise.resolve();
            this.message = ''; this.maintenance = 'normal'; this.finishing = false;
            this.pending = null; this.requests = []; this.renewRetry = false;
        }
        emit() { this.changed(this); }
        pause(message='连接已中断，请保留草稿并重新开始编辑。') {
            this.epoch++; this.token = null; this.pending = null; this.deadline = 0; this.renewRetry = false; this.state = 'paused'; this.message = message; this.emit();
        }
        get canSave() {
            if (this.token && ['read_only','offline','recovering'].includes(this.maintenance)) this.pause('维护已开始，请保留草稿。');
            if (this.token && this.now() >= this.deadline) this.pause('编辑资格已过期，请先保留草稿。');
            return this.state === 'editing' && Boolean(this.token);
        }
        get canEdit() { return this.canSave && !this.finishing && ['normal','scheduled'].includes(this.maintenance); }
        setMaintenance(mode) {
            this.maintenance = mode;
            if (['read_only','offline','recovering'].includes(mode) && (this.token || this.pending || this.state === 'requesting')) this.pause('维护已开始，当前内容保留在本页，请导出草稿。');
            else this.emit();
        }
        enqueue(operation) {
            const result = this.tail.then(operation);
            this.tail = result.catch(() => {});
            return result;
        }
        headers() {
            if (!this.canSave) throw new Error('请先开始编辑；当前内容尚未保存。');
            return {'X-Canvas-Edit-Token':this.token, 'X-Canvas-Generation':String(this.generation), 'X-Canvas-Revision':String(this.revision)};
        }
        async request(suffix, init={}) {
            let response;
            try {
                response = await this.transport(`/api/canvases/${encodeURIComponent(this.id)}/edit-lease${suffix}`, {
                    cache:'no-store', ...init, signal:AbortSignal.timeout(15000)
                });
            } catch (cause) {
                const error = new Error('连接暂时中断，正在重试。', {cause});
                error.retryableTransport = true; throw error;
            }
            const data = await response.json().catch(error => {if(response.ok)throw error;return {};});
            if (!response.ok) {
                const error = new Error({canvas_locked:'已有成员正在编辑。',canvas_lease_lost:'编辑资格已失效，请保留草稿。',
                    canvas_revision_conflict:'服务器版本已改变，请保留草稿后重新载入。',permission_denied:'当前角色没有操作权限。',
                    canvas_transfer_expired:'接手申请已过期或已处理。',canvas_transfer_recipient_changed:'申请人的权限已改变，不能交接。',
                    canvas_transfer_no_holder:'画布目前无人编辑，可以直接开始编辑。',canvas_takeover_confirmation_required:'编辑状态已改变，请重新确认接管。'}[data.detail?.code] || '编辑请求未完成，请刷新状态后重试。');
                error.data = data.detail; error.status = response.status;
                error.retryableTransport = [408,429,502,503,504].includes(response.status) && !data.detail?.code;
                throw error;
            }
            return data;
        }
        accept(data, sentAt) {
            const remaining = Date.parse(data.expires_at) - Date.parse(data.server_time);
            if (!Number.isFinite(remaining) || remaining <= 0 || !data.holder?.is_self || data.generation !== this.generation) throw new Error('编辑资格已变化，请保留草稿。');
            // Use request start time: network latency must never extend the server lease.
            this.deadline = sentAt + remaining;
            if (this.now() >= this.deadline) throw new Error('编辑响应已过期，请重新检查状态。');
            this.status = data;
        }
        async refresh() {
            const epoch = this.epoch;
            const data = await this.request('');
            if (epoch !== this.epoch) return;
            this.status = data;
            if (this.token && (!data.holder?.is_self || data.generation !== this.generation || !data.expires_at)) this.pause('编辑资格已被收回或接管，请保留草稿。');
            else this.emit();
            return data;
        }
        async releaseUnused(grant) {
            // No edits were enabled for this grant. Use its original proof, never
            // the instance's possibly newer credentials or a freshly read revision.
            if (grant?.canvas_id !== this.id || !grant.holder?.is_self || typeof grant.edit_token !== 'string' || !grant.edit_token ||
                !Number.isSafeInteger(grant.generation) || !Number.isSafeInteger(grant.revision)) return;
            try {
                const result = await this.request('/release', {method:'POST', headers:{'X-Canvas-Edit-Token':grant.edit_token,
                    'X-Canvas-Generation':String(grant.generation), 'X-Canvas-Revision':String(grant.revision)}});
                if (result.released && result.generation === grant.generation && result.revision === grant.revision &&
                    !this.token && this.state !== 'closed' && this.status?.generation === grant.generation) {
                    this.status = {...this.status, holder:null, expires_at:null}; this.emit();
                }
            } catch (_) {} // Unconfirmed cleanup expires server-side; preserve the original load error.
        }
        start(reload, options={}) {
            return this.enqueue(async () => {
                if (this.state === 'closed') throw new Error('画布页面已关闭，请重新打开。');
                if (this.canSave) return;
                if (!['normal','scheduled'].includes(this.maintenance)) throw new Error('维护期间不能开始新的编辑。');
                const epoch = ++this.epoch, sentAt = this.now();
                let grant = null, editing = false;
                this.pending = null; this.state = 'starting'; this.message = ''; this.emit();
                try {
                    const data = await this.request('/acquire', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(options)});
                    grant = data;
                    if (epoch !== this.epoch) return;
                    this.token = data.edit_token; this.generation = data.generation; this.revision = data.revision;
                    if (!this.token || !Number.isSafeInteger(this.revision)) throw new Error('服务器未返回有效编辑凭据。');
                    this.accept(data, sentAt);
                    const document = await reload();
                    if (epoch !== this.epoch) return;
                    if (document?.revision !== this.revision) throw new Error('画布版本已变化，请重新开始编辑。');
                    this.state = 'editing';
                    if (!this.canSave) return;
                    editing = true;
                    this.emit();
                } catch (error) {
                    if (epoch === this.epoch) {
                        if (error.data?.canvas_id === this.id) this.status = error.data;
                        this.pause(error.message);
                    }
                    throw error;
                } finally { if (!editing) await this.releaseUnused(grant); }
            });
        }
        renew() {
            // Ownership must not expire behind slow document writes or submissions.
            if(this.renewing)return this.renewing;
            if(this.settlingOwnership)return Promise.resolve();
            const request=(async () => {
                if (!this.canSave) return;
                const epoch = this.epoch, sentAt = this.now();
                try {
                    const data = await this.request('/renew', {method:'POST', headers:this.headers()});
                    if (epoch !== this.epoch) return;
                    this.accept(data, sentAt);
                    // A heartbeat acknowledges ownership, never a document revision.
                    this.renewRetry = false;
                    this.emit();
                } catch (error) {
                    if (epoch === this.epoch) {
                        if(error.retryableTransport && this.canSave){
                            // Keep only the already-proven lease lifetime. No
                            // extension, acquisition or revival from a failed call.
                            this.renewRetry = true; this.emit();
                        } else this.pause(error.message);
                    }
                    throw error;
                }
            })();
            this.renewing=request.finally(()=>{this.renewing=null;});
            return this.renewing;
        }
        async settleOwnership(operation) {
            // Finish outstanding heartbeats before releasing/transferring ownership;
            // a late rejected heartbeat must not invalidate a successful handoff.
            this.settlingOwnership=true;
            try {
                try {await this.renewing;}
                catch(error){if(!error.retryableTransport || !this.canSave)throw error;}
                return await operation();
            }
            finally {this.settlingOwnership=false;}
        }
        async restoreDraft(baseRevision, apply) {
            if (!this.canEdit) throw new Error('请先开始编辑，再恢复草稿。');
            this.finishing = true; this.emit();
            try {
                return await this.enqueue(async () => {
                    if (!this.canSave || !['normal','scheduled'].includes(this.maintenance)) throw new Error('编辑资格已变化，请保留草稿。');
                    if (!Number.isSafeInteger(baseRevision) || baseRevision !== this.revision) throw new Error('草稿与服务器版本不一致，请导出保留，不能覆盖原画布。');
                    const epoch = this.epoch, sentAt = this.now();
                    try {
                        const data = await this.request('/renew', {method:'POST', headers:this.headers()});
                        if (epoch !== this.epoch || !this.canSave || !['normal','scheduled'].includes(this.maintenance)) throw new Error('恢复期间编辑资格已变化，请保留草稿。');
                        this.accept(data, sentAt);
                        if (data.revision !== baseRevision) throw new Error('服务器版本已改变，请保留草稿后重新载入。');
                        // Apply synchronously inside the write queue. No saved credentials or
                        // public presence can authorize a restore, and no PUT is sent here.
                        apply();
                        return true;
                    } catch (error) { if (epoch === this.epoch) this.pause(error.message); throw error; }
                });
            } finally { this.finishing = false; this.emit(); }
        }
        requestTransfer() {
            return this.enqueue(async () => {
                if (this.state === 'closed') throw new Error('画布页面已关闭，请重新打开。');
                if (this.canSave) throw new Error('本页已经在编辑，无需申请接手。');
                if (this.pending) return;
                if (!['normal','scheduled'].includes(this.maintenance)) throw new Error('维护期间不能申请接手。');
                const epoch = ++this.epoch;
                this.state = 'requesting'; this.message = ''; this.emit();
                try {
                    const data = await this.request('/transfers', {method:'POST'});
                    if (epoch !== this.epoch) return;
                    if (!data.id || !data.edit_token || !Number.isSafeInteger(data.generation)) throw new Error('接手申请响应不完整，请重新检查状态。');
                    this.pending = {id:data.id, token:data.edit_token, generation:data.generation};
                    this.state = 'waiting'; this.message = '已申请接手，等待当前编辑者保存并交接。'; this.emit();
                } catch (error) { if (epoch === this.epoch) this.pause(error.message); throw error; }
            });
        }
        refreshTransfers(reload) {
            return this.enqueue(async () => {
                const epoch = this.epoch;
                const data = await this.request('/transfers');
                if (epoch !== this.epoch) return;
                if (data.lease?.canvas_id !== this.id || !Array.isArray(data.requests)) throw new Error('交接状态响应不完整。');
                this.requests = data.requests; this.status = data.lease;
                if (this.token && (!data.lease.holder?.is_self || data.lease.generation !== this.generation || !data.lease.expires_at)) {
                    this.pause('编辑资格已被收回或接管，请保留草稿。'); return;
                }
                if (!this.pending) { this.emit(); return; }
                const pending = this.pending, record = data.requests.find(row => row.id === pending.id);
                if (!record || ['expired','rejected'].includes(record.status)) {
                    this.pending = null; this.state = 'view';
                    this.message = record?.status === 'rejected' ? '编辑者拒绝了接手申请。' : '接手申请已过期，请重新申请。'; this.emit(); return;
                }
                if (record.status !== 'approved') { this.emit(); return; }
                // Only this requesting page knows the private target token. Even an
                // approved public record for this account does not grant another page rights.
                if (data.lease.generation !== pending.generation + 1 || !data.lease.holder?.is_self) {
                    this.pause('交接后编辑资格又发生了变化，请重新检查。'); return;
                }
                this.state = 'starting'; this.emit();
                const sentAt = this.now();
                let grant = null, editing = false;
                try {
                    const accepted = await this.request('/renew', {method:'POST', headers:{'X-Canvas-Edit-Token':pending.token,
                        'X-Canvas-Generation':String(pending.generation + 1)}});
                    grant = {...accepted, edit_token:pending.token};
                    if (epoch !== this.epoch) return;
                    if (accepted.generation !== pending.generation + 1 || !Number.isSafeInteger(accepted.revision)) throw new Error('交接凭据与当前版本不一致，请重新检查。');
                    this.token = pending.token; this.generation = accepted.generation; this.revision = accepted.revision;
                    this.accept(accepted, sentAt);
                    const document = await reload();
                    if (epoch !== this.epoch) return;
                    if (document?.revision !== this.revision) throw new Error('交接画布版本已变化，请保留草稿后重新载入。');
                    this.pending = null; this.state = 'editing'; this.message = '已接手编辑';
                    if (this.canSave) { editing = true; this.emit(); }
                } catch (error) { if (epoch === this.epoch) this.pause(error.message); throw error; }
                finally { if (!editing) await this.releaseUnused(grant); }
            });
        }
        async resolveTransfer(id, {approve, confirm=false}, flush) {
            if (!this.canSave || this.finishing) return false;
            if (approve && !confirm) throw new Error('请确认保存并交接。');
            if (approve && !this.canEdit) throw new Error('维护期间不能交接，请保存并结束编辑。');
            this.finishing = true; this.emit();
            try {
                if (approve && !await flush()) return false;
                return await this.enqueue(() => this.settleOwnership(async () => {
                    const epoch = this.epoch;
                    try {
                        const data = await this.request('/transfers/' + encodeURIComponent(id), {method:'POST',
                            headers:{...this.headers(), 'Content-Type':'application/json'}, body:JSON.stringify({approve,confirm})});
                        if (epoch !== this.epoch) return false;
                        if (data.status !== (approve ? 'approved' : 'rejected')) throw new Error('交接结果尚未确认，请检查状态。');
                        if (approve && (data.lease?.generation !== this.generation + 1 || data.lease?.revision !== this.revision || !data.lease?.holder)) throw new Error('交接版本尚未确认，请检查状态。');
                        this.requests = this.requests.filter(row => row.id !== id);
                        if (approve) {
                            this.epoch++; this.token = null; this.pending = null; this.deadline = 0;
                            this.status = data.lease; this.state = 'view'; this.message = '已保存并交接给 ' + (data.lease?.holder?.display_name || '申请人');
                        } else this.message = '已拒绝接手申请';
                        this.emit(); return true;
                    } catch (error) {
                        if (epoch === this.epoch) {
                            if (['canvas_transfer_expired','canvas_transfer_recipient_changed','canvas_transfer_not_found'].includes(error.data?.code)) {
                                this.message = error.message; this.emit();
                            } else this.pause(error.message);
                        }
                        throw error;
                    }
                }));
            } finally { this.finishing = false; this.emit(); }
        }
        write(path, init, transport=this.transport, allowRemoval=false) {
            const operation=()=>this.writeWithLease(path,init,transport,allowRemoval);
            // Cancellation does not advance the canvas revision. It must reach the
            // server even when a sibling task's admission response is outstanding.
            if(this.admissionCancels&&init.method==='POST'&&/^\/api\/canvas-(?:image|video)-tasks\/[^/]+\/cancel$/.test(new URL(path,'http://canvas.local').pathname)){
                const result=operation();this.admissionCancels.push(result.catch(()=>{}));return result;
            }
            return this.enqueue(operation);
        }
        withMediaAdmissions(dispatch){
            return this.enqueue(async()=>{
                this.admissionCancels=[];
                try{
                    return await dispatch((path,init)=>{
                        if(!/^\/api\/canvas-(?:image|video)-tasks$/.test(path)||init.method!=='POST')throw Error('批量受理仅支持媒体任务');
                        return this.writeWithLease(path,init,this.transport,false,true);
                    });
                }finally{
                    const cancels=this.admissionCancels;this.admissionCancels=null;await Promise.all(cancels);
                }
            });
        }
        async writeWithLease(path,init,transport,allowRemoval,mediaAdmission=false){
            const epoch = this.epoch;
            const headers = new Headers(init.headers);
            Object.entries(this.headers()).forEach(([key,value]) => headers.set(key,value));
            const request = {...init, headers, signal:init.signal || AbortSignal.timeout(30000)};
            const wholeCanvas = [`/api/canvases/${encodeURIComponent(this.id)}`,`/api/canvases/${encodeURIComponent(this.id)}/delta`].includes(new URL(path, 'http://canvas.local').pathname) && init.method?.toUpperCase() === 'PUT';
            const removal=allowRemoval&&this.finishing&&init.method?.toUpperCase()==='DELETE'&&new URL(path,'http://canvas.local').pathname===`/api/canvases/${encodeURIComponent(this.id)}`;
            if (!this.canEdit && !wholeCanvas && !removal) throw new Error('维护准备期间只能保存当前画布或结束编辑。');
            if (wholeCanvas) request.body = JSON.stringify({...JSON.parse(init.body), base_revision:this.revision});
            try {
                const response = await transport(path, request);
                const data = await response.clone().json().catch(() => ({}));
                if (epoch !== this.epoch) throw new Error('页面编辑资格已改变，请保留当前草稿。');
                if (!response.ok) {
                    const taskSubmission = /^\/api\/canvas-(image|video|llm|audio|model|mediakit)-tasks$/.test(new URL(path, 'http://canvas.local').pathname);
                    const rejectedModel = taskSubmission && response.status === 403 && ['model_not_available','model_resolution_not_allowed'].includes(data.detail?.code);
                    const changedDelivery = wholeCanvas && new URL(path,'http://canvas.local').pathname.endsWith('/delta')
                        && response.status===409 && data.detail?.code==='canvas_delta_delivery_changed';
                    const refusedCancel=response.status===409&&data.detail?.code==='media_task_already_submitted';
                    const uncertainAdmission=mediaAdmission&&response.status>=500&&!String(data.detail?.code||'').includes('maintenance');
                    if (!uncertainAdmission && !refusedCancel && !rejectedModel && !changedDelivery && ([401,403,409,423,428,503].includes(response.status) || response.status >= 500)) {
                        const reason = typeof data.detail === 'string' ? data.detail : data.detail?.message;
                        this.pause((reason ? reason + ' ' : '') + '写入未完成，已停止自动重试，请保留草稿。');
                    }
                    return response;
                }
                const revision = data.canvas?.revision;
                if (Number.isSafeInteger(revision)) {
                    if (revision < this.revision) throw new Error('服务器返回了过期版本。');
                    this.revision = revision;
                } else if (wholeCanvas) throw new Error('保存响应缺少版本，无法确认保存结果。');
                this.emit();
                return response;
            } catch (error) { if (!mediaAdmission && epoch === this.epoch) this.pause('保存结果尚未确认，请保留草稿。'); throw error; }
        }
        async joinResult(taskId, flush, reload, valid=() => true) {
            if(!this.canEdit || this.finishing) throw new Error('请先开始编辑，再加入结果。');
            const epoch=this.epoch;
            this.finishing=true;this.emit();
            try {
                if(!await flush()) throw new Error('当前更改尚未保存，请保留草稿后重试。');
                if(!valid() || epoch!==this.epoch || !this.canSave) throw new Error('编辑状态已改变，请重新打开结果列表。');
                const data=await this.enqueue(async () => {
                    if(!valid() || epoch!==this.epoch || !this.canSave || !['normal','scheduled'].includes(this.maintenance)) throw new Error('编辑状态已改变，请重新打开结果列表。');
                    const response=await this.transport('/api/canvases/'+encodeURIComponent(this.id)+'/task-results/'+encodeURIComponent(taskId)+'/join',
                        {method:'POST',headers:this.headers(),signal:AbortSignal.timeout(30000)});
                    const data=await response.json();
                    if(!response.ok) {const error=new Error({task_result_assets_unavailable:'结果素材当前不可用，请保留任务并检查素材。',
                        task_result_not_ready:'任务尚未完成，请刷新结果列表。',task_result_node_conflict:'结果节点已被修改，请先核对已有节点。'}[data.detail?.code] || '结果尚未确认加入，请刷新画布后核对。');throw error;}
                    if(epoch!==this.epoch || !valid() || !this.canSave || !Number.isSafeInteger(data.canvas?.revision) || data.canvas.revision<this.revision || data.canvas.id!==this.id) throw new Error('结果加入状态尚未确认，请重新载入画布核对。');
                    this.revision=data.canvas.revision;this.emit();return data;
                });
                if(!valid() || epoch!==this.epoch || !this.canSave) throw new Error('编辑状态已改变，结果已保存在服务器，请重新载入核对。');
                const document=await reload();
                if(!valid() || epoch!==this.epoch || !this.canSave || document?.revision!==data.canvas?.revision) throw new Error('结果已保存在服务器，请重新载入画布核对。');
                return data;
            } catch(error) {
                if(epoch===this.epoch) this.pause(error.message);
                throw error;
            } finally {this.finishing=false;this.emit();}
        }
        async finish(flush) {
            if (!this.canSave || this.finishing) return false;
            this.finishing = true; this.emit();
            try {
            // Flush uses write(), so must happen outside the serialized request queue.
            if (!await flush()) return false;
            return await this.enqueue(() => this.settleOwnership(async () => {
                const epoch = this.epoch;
                try {
                    const data = await this.request('/release', {method:'POST', headers:this.headers()});
                    if (epoch !== this.epoch) return false;
                    if (!data.released || data.revision !== this.revision) throw new Error('结束编辑尚未确认。');
                    this.epoch++; this.token = null; this.deadline = 0; this.status = null; this.state = 'view'; this.message = '已保存并结束编辑'; this.emit();
                    return true;
                } catch (error) { if (epoch === this.epoch) this.pause(error.message); throw error; }
            }));
            } finally { this.finishing = false; this.emit(); }
        }
        async remove(flush, transport=this.transport) {
            if(!this.canEdit||this.finishing)throw new Error('请先开始编辑画布');
            this.finishing=true;this.emit();
            try {
                if(!await flush())throw new Error('当前更改尚未保存，请稍后重试');
                const response=await this.write(`/api/canvases/${encodeURIComponent(this.id)}`,{method:'DELETE'},transport,true);
                if(!response.ok)return response;
                const data=await response.clone().json();
                if(data.ok!==true||data.canvas?.id!==this.id||!data.canvas.deleted_at){this.pause('删除结果尚未确认，请刷新目录核对');throw new Error(this.message);}
                try {
                    await this.enqueue(()=>this.settleOwnership(async()=>{
                        const result=await this.request('/release',{method:'POST',headers:this.headers()});
                        if(!result.released||result.revision!==this.revision)throw new Error('编辑资格结束未确认');
                        this.epoch++;this.token=null;this.deadline=0;this.status=null;this.state='view';this.message='画布已移入回收站';this.emit();
                    }));
                } catch(error) {this.pause('画布已移入回收站；编辑资格结束未确认，将自动到期');}
                return response;
            } finally {this.finishing=false;this.emit();}
        }
        abandon() {
            if (!this.token) return Promise.resolve();
            const headers={'X-Canvas-Edit-Token':this.token,'X-Canvas-Generation':String(this.generation)};
            return this.transport(`/api/canvases/${encodeURIComponent(this.id)}/edit-lease/abandon`,
                {method:'POST',headers,keepalive:true}).catch(() => {});
        }
        dispose() { this.epoch++; this.token = null; this.pending = null; this.deadline = 0; this.state = 'closed'; }
    }
    if (typeof module === 'object' && module.exports) module.exports = CanvasEditLease;
    else window.CanvasEditLease = CanvasEditLease;
})();
