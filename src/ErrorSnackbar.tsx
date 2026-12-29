import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleAlert, X } from 'lucide-react'
import './snackbar.css'

const ErrorContext = createContext<(message:ReactNode)=>void>(()=>{})
type Notice = { id:number; message:ReactNode }

export function ErrorSnackbarProvider({children}:{children:ReactNode}) {
  const [notices,setNotices]=useState<Notice[]>([])
  const next=useRef(0)
  const surface=useRef<HTMLDivElement>(null)
  const notify=useCallback((message:ReactNode)=>{
    if(!message)return
    setNotices(items=>items.some(item=>item.message===message)?items:[...items,{id:++next.current,message}])
  },[])
  const dismiss=useCallback((id:number)=>setNotices(items=>items.filter(item=>item.id!==id)),[])
  useEffect(()=>{
    let focusScheduled=false
    const invalid=(event:Event)=>{
      const field=event.target
      if(field instanceof HTMLInputElement||field instanceof HTMLSelectElement||field instanceof HTMLTextAreaElement){
        event.preventDefault()
        const label=field.labels?.[0]?.textContent?.trim()
        const validity=field.validity
        const message=validity.valueMissing?'Veuillez renseigner ce champ.':validity.typeMismatch?'Veuillez saisir une valeur au format attendu.':validity.tooShort?'La valeur saisie est trop courte.':validity.rangeUnderflow||validity.rangeOverflow?'La valeur saisie est hors des limites autorisées.':validity.patternMismatch?'Veuillez respecter le format demandé.':field.validationMessage
        notify(`${label?`${label} : `:''}${message}`)
        if(!focusScheduled){focusScheduled=true;queueMicrotask(()=>{field.focus();focusScheduled=false})}
      }
    }
    document.addEventListener('invalid',invalid,true)
    return()=>document.removeEventListener('invalid',invalid,true)
  },[notify])
  useEffect(()=>{
    if(notices.length&&surface.current&&!surface.current.matches(':popover-open'))surface.current.showPopover?.()
    if(!notices.length&&surface.current?.matches(':popover-open'))surface.current.hidePopover?.()
  },[notices.length])
  return <ErrorContext.Provider value={notify}>{children}{createPortal(<div ref={surface} popover="manual" className="error-snackbar-stack" aria-label="Messages d’erreur">{notices.slice(0,3).map(notice=><Snackbar key={notice.id} notice={notice} dismiss={dismiss}/>)}</div>,document.body)}</ErrorContext.Provider>
}

function Snackbar({notice,dismiss}:{notice:Notice;dismiss:(id:number)=>void}) {
  const [paused,setPaused]=useState(false)
  useEffect(()=>{
    if(paused)return
    const timer=window.setTimeout(()=>dismiss(notice.id),12000)
    return()=>window.clearTimeout(timer)
  },[paused,notice.id,dismiss])
  return <div className="error-snackbar" role="alert" aria-atomic="true" onMouseEnter={()=>setPaused(true)} onMouseLeave={()=>setPaused(false)} onFocus={()=>setPaused(true)} onBlur={(event)=>{if(!event.currentTarget.contains(event.relatedTarget))setPaused(false)}}><CircleAlert size={22} aria-hidden="true"/><span>{notice.message}</span><button type="button" aria-label="Fermer le message d’erreur" onClick={()=>dismiss(notice.id)}><X size={20} aria-hidden="true"/></button></div>
}

// Replaces inline error presentation without changing validation or error state.
export default function ErrorSnackbar({children}:{children:ReactNode}) {
  const notify=useContext(ErrorContext)
  useEffect(()=>{if(children)notify(children)},[children,notify])
  return null
}
