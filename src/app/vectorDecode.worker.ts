/** Earth supplies the worker realm; Engine owns the vector MVT decode protocol. */
import { installVectorDecodeWorkerKernel, type VectorDecodeWorkerKernelPorts } from "@foss-earth/engine/browser";

installVectorDecodeWorkerKernel({
  scope: self as unknown as VectorDecodeWorkerKernelPorts["scope"],
  onError: error => console.error("Earth vector decode worker", error),
});
