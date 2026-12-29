import { WorkflowEntrypoint } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { runImageWorkflow } from './run.js';

// 仅接受绑定触发，不发布 HTTP 创建端点。
export default { fetch: () => new Response(null, { status: 404 }) };

export class ImageWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    return runImageWorkflow(event.payload, step, this.env, { fetch, NonRetryableError });
  }
}
