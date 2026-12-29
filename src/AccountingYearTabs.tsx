import { useId, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import './accounting-years.css'

export default function AccountingYearTabs({minimum,maximum,value,onChange,label,disabled=false}:{minimum:number;maximum:number;value:number;onChange:(year:number)=>void;label:string;disabled?:boolean}) {
  const id=useId()
  const viewport=useRef<HTMLDivElement>(null)
  const lastStart=Math.max(minimum,maximum-9)
  const [direction,setDirection]=useState(1)
  const [offset,setOffset]=useState(Math.max(minimum,Math.min(value-8,lastStart)))
  const start=Math.max(minimum,Math.min(offset,lastStart))
  const years=Array.from({length:Math.min(10,maximum-start+1)},(_,index)=>start+index)
  const slide=(direction:number)=>{setDirection(direction);setOffset(Math.max(minimum,Math.min(start+direction*10,lastStart)));viewport.current?.scrollTo({left:0,behavior:'smooth'})}
  const focusYear=(year:number)=>{onChange(year);if(year<start)setOffset(year);if(year>start+9)setOffset(Math.min(year-9,lastStart));requestAnimationFrame(()=>document.getElementById(`${id}-${year}`)?.focus())}
  return <div className="accounting-year-picker"><button className="accounting-year-arrow" type="button" title="Exercices précédents" aria-label={`Exercices précédents — ${label}`} disabled={disabled||start<=minimum} onClick={()=>slide(-1)}><ChevronLeft size={18}/></button><div ref={viewport} className="accounting-year-viewport"><div key={start} className={`accounting-year-tabs ${direction>0?'years-forward':'years-backward'}`} role="tablist" aria-label={`Exercices comptables — ${label}`}>{years.map((year,index)=><button id={`${id}-${year}`} key={year} type="button" role="tab" aria-selected={value===year} tabIndex={value===year||index===0&&(value<start||value>start+9)?0:-1} disabled={disabled} onClick={()=>onChange(year)} onKeyDown={event=>{const target=event.key==='ArrowRight'?Math.min(maximum,year+1):event.key==='ArrowLeft'?Math.max(minimum,year-1):event.key==='Home'?minimum:event.key==='End'?maximum:null;if(target!==null){event.preventDefault();focusYear(target)}}}>{year}</button>)}</div></div><button className="accounting-year-arrow" type="button" title="Exercices suivants" aria-label={`Exercices suivants — ${label}`} disabled={disabled||start>=lastStart} onClick={()=>slide(1)}><ChevronRight size={18}/></button></div>
}
