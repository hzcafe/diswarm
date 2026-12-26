import { ButtonStyle } from 'discord.js';
import { discordButton, pageButtons } from './components.js';
import { sha256Json } from './digest.js';

export type PublicationControl = {token:string; page?:number};
type Preview = { title:string; details:string[]; grants:string[]; decision:string; label:string };

const pageToken = (token:string,page:number)=>sha256Json(['plan-preview',token,page]).slice(0,32);

export function previewStep(token:string, control?:PublicationControl) {
  if (!control) return 0;
  const expected = control.page===undefined ? token : pageToken(token,control.page);
  if (control.token!==expected) throw new Error('The proposal changed. Reopen the plan.');
  return control.page;
}

function split(block:string, limit:number) {
  const parts=[];
  while (block.length>limit) {
    const at=block.lastIndexOf(' ',limit);
    if (at<=0) throw new Error('The plan contains an oversized field.');
    parts.push(block.slice(0,at));
    block=block.slice(at+1);
  }
  return [...parts,block];
}

function pack(blocks:string[], limit:number) {
  const pages:string[]=[];
  for (const text of blocks.flatMap(block=>split(block,limit))) {
    const last=pages.at(-1);
    if (last && last.length+1+text.length<=limit) pages[pages.length-1]=last+'\n'+text;
    else pages.push(text);
  }
  return pages;
}

function previewPages({title,details,grants,decision}:Preview) {
  const closing=[...grants,decision].join('\n');
  const body=[title,...details,'',closing].join('\n');
  if (body.length<=2000) return [body];
  const limit=2000-title.length-32;
  const end=closing.length<=limit ? [closing] : [...grants,decision];
  const parts=pack([...details,...end],limit);
  return parts.map((part,i)=>title+'\n-# Page '+(i+1)+'/'+parts.length+'\n'+part);
}

export function proposalPage(prefix:string, token:string, page:number, preview:Preview) {
  const all=previewPages(preview);
  const content=all[page];
  if (!content || content.length>2000) throw new Error('Reopen the plan.');
  const more=page+1<all.length;
  const buttons=pageButtons(page,more,(label,index)=>
    discordButton(prefix+'publish:'+pageToken(token,index)+':'+index,label));
  if (!more) buttons.push(discordButton(prefix+'publish:'+token,preview.label,ButtonStyle.Primary));
  return {content,buttons};
}
