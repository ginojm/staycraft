import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import './confirmation.css'

type Request = {message:string;title?:string;confirmLabel?:string;resolve:(answer:boolean)=>void}
const pending:Request[]=[]
const listeners=new Set<()=>void>()
const changed=()=>listeners.forEach(listener=>listener())
export function confirmAction(message:string,options:{title?:string;confirmLabel?:string}={}):Promise<boolean> {
  return new Promise(resolve=>{pending.push({message,...options,resolve});changed()})
}
export default function ConfirmDialog() {
  const [request,setRequest]=useState<Request|undefined>(pending[0])
  const dialog=useRef<HTMLDialogElement>(null)
  const finish=(answer:boolean)=>{const item=pending.shift();item?.resolve(answer);changed()}
  useEffect(()=>{const update=()=>setRequest(pending[0]);listeners.add(update);update();return()=>{listeners.delete(update)}},[])
  useEffect(()=>{if(request&&!dialog.current?.open)dialog.current?.showModal();if(!request&&dialog.current?.open)dialog.current.close()},[request])
  return createPortal(<dialog ref={dialog} className="confirmation-dialog" aria-labelledby="confirmation-title" aria-describedby="confirmation-message" onCancel={event=>{event.preventDefault();finish(false)}}><h2 id="confirmation-title">{request?.title||'Confirmer cette action'}</h2><p id="confirmation-message" style={{whiteSpace:'pre-line'}}>{request?.message}</p><footer><button type="button" className="text-button" autoFocus onClick={()=>finish(false)}>Annuler</button><button type="button" className="button-dark" onClick={()=>finish(true)}>{request?.confirmLabel||'Confirmer'}</button></footer></dialog>,document.body)
}
