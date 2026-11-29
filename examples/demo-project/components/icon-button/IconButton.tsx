import React from 'react';
import {Button} from '../react-button/Button';
export function IconButton({onClick}:{onClick:()=>void}){return <Button designId="create-project" onClick={onClick}><svg data-design-id="create-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12" stroke="currentColor" strokeWidth="2"/></svg>Create project</Button>;}
