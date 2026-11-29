import React from 'react';
import '../button/button.js';
export function Button({children,variant='primary',designId,instanceId,onClick}:{children:React.ReactNode;variant?:'primary'|'secondary';designId:string;instanceId?:string;onClick?:()=>void}){return React.createElement('design-button',{'data-design-id':designId,'data-design-instance':instanceId,'data-component-id':'component-react-button',variant,onClick},children);}
