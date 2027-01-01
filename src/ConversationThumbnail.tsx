import { useEffect, useState } from 'react'
import { Home } from 'lucide-react'
import { photoUrl } from './data'

export default function ConversationThumbnail({property,image,owner,ownerImage,traveler,travelerImage,hostView=false,large=false}:{property:string;image:string;owner?:string;ownerImage?:string;traveler?:string;travelerImage?:string;hostView?:boolean;large?:boolean}) {
  const person=hostView?traveler:owner
  const personImage=hostView?travelerImage:ownerImage
  const personLabel=hostView?'Voyageur':'Hôte'
  const [propertyFailed,setPropertyFailed]=useState(false)
  const [ownerFailed,setOwnerFailed]=useState(false)
  useEffect(()=>{setPropertyFailed(false)},[image])
  useEffect(()=>{setOwnerFailed(false)},[personImage])
  const initials=person?.trim().split(/\s+/).map(part=>part[0]).join('').slice(0,2).toUpperCase()||'?'
  const propertyContent=image&&!propertyFailed?<img src={photoUrl(image,160)} alt={`Logement : ${property}`} onError={()=>setPropertyFailed(true)}/>:<Home size={21} aria-label={`Logement : ${property}`}/>
  const personContent=personImage&&!ownerFailed?<img src={personImage} alt={`${personLabel} : ${person||'non renseigné'}`} onError={()=>setOwnerFailed(true)}/>:<span aria-label={`${personLabel} : ${person||'non renseigné'}`}>{initials}</span>
  return <span className={`conversation-avatar-wrap${large?' large':''}`}>
    <span className={`conversation-property-main${hostView?' conversation-person-main':''}`}>{hostView?personContent:propertyContent}</span>
    <span className={`conversation-owner-thumb${hostView?' conversation-property-mini':''}`} title={hostView?property:`${personLabel} : ${person||'non renseigné'}`}>{hostView?propertyContent:personContent}</span>
  </span>
}
