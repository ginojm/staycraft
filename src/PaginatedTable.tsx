import { Children, cloneElement, isValidElement, useId, useState, type ReactElement, type ReactNode, type TableHTMLAttributes } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import './pagination.css'

export default function PaginatedTable({children,...props}:TableHTMLAttributes<HTMLTableElement>) {
  const id=useId()
  const parts=Children.toArray(children)
  const body=parts.find(part=>isValidElement(part)&&part.type==='tbody') as ReactElement<{children?:ReactNode}>|undefined
  const rows=Children.toArray(body?.props.children)
  const signature=rows.map(row=>isValidElement(row)?row.key:'').join('|')
  const [size,setSize]=useState(10)
  const [position,setPosition]=useState({page:1,signature})
  const pages=Math.max(1,Math.ceil(rows.length/size))
  const page=position.signature===signature?Math.min(position.page,pages):1
  const start=(page-1)*size
  const go=(next:number)=>setPosition({page:Math.max(1,Math.min(pages,next)),signature})
  return <div className="paginated-table"><table {...props}>{parts.map(part=>part===body&&body?cloneElement(body,{},rows.slice(start,start+size)):part)}</table><nav className="table-pagination" aria-label="Pagination du tableau"><label htmlFor={id}>Lignes par page<select id={id} name={`page-size-${id}`} value={size} onChange={event=>{setSize(Number(event.target.value));go(1)}}>{[5,10,25,50].map(value=><option key={value} value={value}>{value}</option>)}</select></label><span className="table-pagination-count" role="status">{rows.length?start+1:0}–{Math.min(start+size,rows.length)} sur {rows.length}</span><div className="table-pagination-controls"><button type="button" title="Page précédente" aria-label="Page précédente" disabled={page===1} onClick={()=>go(page-1)}><ChevronLeft size={18}/></button><span>Page {page} / {pages}</span><button type="button" title="Page suivante" aria-label="Page suivante" disabled={page===pages} onClick={()=>go(page+1)}><ChevronRight size={18}/></button></div></nav></div>
}
