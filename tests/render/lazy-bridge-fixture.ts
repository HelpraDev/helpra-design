import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import type { createPreviewBridge } from '../../src/render/bridge-client.js';
import type { PreviewCommand, PreviewEvent, RenderRecord } from '../../src/contracts/render.js';

type Command = Pick<PreviewCommand, 'type' | 'payload'>;
export interface Host extends Window {
 PreviewBridge: { createPreviewBridge: typeof createPreviewBridge };
 events: PreviewEvent[];
 sent: Command[];
 bridge: ReturnType<typeof createPreviewBridge>;
}

export async function browserBridge(): Promise<string> {
 const result = await build({
  configFile: false, envDir: false, publicDir: false, logLevel: 'silent',
  build: { write: false, lib: { entry: fileURLToPath(new URL('../../src/render/bridge-client.ts', import.meta.url)), formats: ['iife'], name: 'PreviewBridge' } },
 });
 const bundle = Array.isArray(result) ? result[0] : result;
 if (!bundle || !('output' in bundle) || bundle.output[0]?.type !== 'chunk') throw new Error('Bridge bundle missing');
 return bundle.output[0].code;
}

export async function mount(page: Page, record: RenderRecord, autoNegotiate = false) {
 await page.evaluate(({record,autoNegotiate}) => {
  const host = window as unknown as Host;
  host.bridge?.dispose();
  document.querySelector('iframe')?.remove();
  host.events = []; host.sent = [];
  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'width:460px;height:260px';
  const bridge = host.PreviewBridge.createPreviewBridge(iframe,record,event => {
   host.events.push(event);
   if (autoNegotiate && event.type === 'inspection-ready') {
    const command = {type:'enable-lazy-tree' as const,payload:{requestId:'auto-enable'}};
    host.sent.push(command); bridge.send(command);
   }
  });
  host.bridge = bridge;
  iframe.src = record.previewUrl!; document.body.append(iframe);
 }, {record,autoNegotiate});
}
export function send(page: Page, command: Command) {
 return page.evaluate(command => { const host = window as unknown as Host; host.sent.push(command); host.bridge.send(command); }, command);
}
export function count(page: Page, type: PreviewEvent['type']) {
 return page.evaluate(type => (window as unknown as Host).events.filter(event => event.type === type).length,type);
}
export function last<T extends PreviewEvent['type']>(page: Page, type: T) {
 return page.evaluate(type => (window as unknown as Host).events.findLast(event => event.type === type)?.payload,type) as Promise<Extract<PreviewEvent,{type:T}>['payload'] | undefined>;
}

// A v1-only wire peer: no capability advertisement and exact empty tree queries.
// The parent is the current production bridge bundle on a different origin.
export function legacyDocument(record: RenderRecord, origin: string): string {
 const envelope = JSON.stringify({protocol:'helpra-design-preview',version:1,renderId:record.renderId,channelId:record.channelId});
 return '<!doctype html><button data-design-id="old">Legacy</button><script>' +
  'const envelope='+envelope+', originOfEditor='+JSON.stringify(origin)+';' +
  'const send=(type,payload)=>parent.postMessage({...envelope,type,payload},originOfEditor);' +
  'const row=()=>({id:"dom:0",nodeId:"old",tag:"button",text:document.querySelector("button").textContent,rect:{x:0,y:0,width:30,height:20},tokens:[],mapping:"unknown"});' +
  'const push=()=>send("tree",{nodes:[row()]});' +
  'onmessage=e=>{if(e.origin!==originOfEditor||e.source!==parent)return;const m=e.data;if(m.renderId!==envelope.renderId||m.channelId!==envelope.channelId)return;' +
  'if(m.type==="query-tree"&&Object.keys(m.payload).length===0)push();if(m.type==="select"&&m.payload.nodeId==="old")send("selection",{node:row()})};' +
  'new MutationObserver(push).observe(document.body,{childList:true,subtree:true,characterData:true});send("ready",{scenario:"default",complete:true});push();</script>';
}
