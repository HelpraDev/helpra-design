import './button.css';
export class DesignButton extends HTMLElement {
 connectedCallback() { if (this.querySelector('button')) return; const button=document.createElement('button'); button.type='button'; button.className='hd-button'; button.dataset.componentId='component-button'; button.dataset.componentVariant=this.getAttribute('variant')||'primary'; button.dataset.designId=(this.getAttribute('data-design-id')||'button')+'-control'; if(this.getAttribute('data-design-instance'))button.dataset.designInstance=this.getAttribute('data-design-instance'); while(this.firstChild)button.append(this.firstChild); this.append(button); window.__HELPRA_SCENARIO_READY__=true; }
}
if(!customElements.get('design-button'))customElements.define('design-button',DesignButton);
