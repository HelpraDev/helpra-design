/** This function is serialized into the preview runtime. Keep its dependencies inside. */
export function openRuntimeChannel(options: { privateChannel?: boolean; controlOrigin: string; channelId: string; renderId: string },
 protocol: string) {
 let port: MessagePort | undefined;
 let receive: (value: unknown) => void;
 const backlog: unknown[] = [];
 const identity = { protocol, version: 1, channelId: options.channelId, renderId: options.renderId };
 return {
  send(type: string, payload: unknown) {
   if (parent === window) return;
   const message = { ...identity, type, payload };
   if (!options.privateChannel) parent.postMessage(message, options.controlOrigin);
   else if (port) port.postMessage(message);
   else if (backlog.length < 32) backlog.push(message);
  },
  start(onCommand: (value: unknown) => void) {
   receive = onCommand;
   if (parent === window) return;
   function fromParent(event: MessageEvent<unknown>) {
    if (event.source !== parent || event.origin !== options.controlOrigin) return;
    if (!options.privateChannel) { receive(event.data); return; }
    const value = event.data;
    if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'connect-port' ||
        !('protocol' in value) || value.protocol !== protocol ||
        !('channelId' in value) || value.channelId !== options.channelId ||
        !('renderId' in value) || value.renderId !== options.renderId || event.ports.length !== 1) return;
    port = event.ports[0];
    if (!port) return;
    removeEventListener('message', fromParent);
    port.onmessage = (event: MessageEvent<unknown>) => receive(event.data);
    for (const message of backlog.splice(0)) port.postMessage(message);
   }
   addEventListener('message', fromParent);
   if (options.privateChannel) parent.postMessage({ ...identity, type: 'preview-hello' }, options.controlOrigin);
  },
 };
}
