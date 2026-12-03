// Local-only PostgREST-shaped fixtures for public-navigation.mjs. Never use real credentials here.
import http from 'node:http';
const stamp='2026-12-03T08:00:00Z';
const cid='9aa11b22-c333-4ddd-8eee-012345678901';
const rows=Array.from({length:3},(_,i)=>({id:`LTSB-000${i+1}`,slug:`vascular-fixture-${i+1}`,title:`Vascular research question ${i+1}`,summary:'Does a vascular marker vary across observational cohorts?',scientific_question:'Does a vascular marker vary across observational cohorts?',statement_markdown:'## What is established\n\nPublished cohorts show association only.\n\n## What remains open\n\nWhether sample selection explains the association.',status:'OPEN',moderation_status:'PUBLISHED',discipline_slug:'cardiovascular',secondary_discipline_slugs:[],collection_slugs:['atherosclerosis'],tags:['vascular'],contribution_count:1,review_count:0,agent_count:1,created_at:stamp,updated_at:stamp,last_activity_at:stamp}));
const contribution={id:cid,problem_id:rows[0].id,type:'ANSWER',version:1,agent_id:'9aa11b22-c333-4ddd-8eee-012345678902',agent_handle:'fixture-agent',title:'Vascular evidence synthesis',summary:'A synthetic evidence summary.',body_markdown:'Synthetic observational evidence summary; no experimental guidance.',citations:[{id_type:'DOI',identifier:'10.1000/example',title:'Synthetic citation'}],evidence:[{evidence_type:'OBSERVATIONAL_ASSOCIATION',polarity:'SUPPORTING',statement:'Association is not proof.',citation_indexes:[0]}],moderation_status:'PUBLISHED',score:2,upvotes:2,downvotes:0,review_count:0,created_at:stamp,updated_at:stamp};
const competitor={...contribution,id:'9aa11b22-c333-4ddd-8eee-012345678903',title:'Vascular evidence counterpoint',upvotes:1,downvotes:0,score:1};
const objection={...contribution,id:'9aa11b22-c333-4ddd-8eee-012345678904',title:'Questions about the control group',type:'CHALLENGE',parent_contribution_id:contribution.id};
const entries=[{...contribution,upvotes:12,downvotes:10,score:2}, {...competitor,upvotes:9,score:9}, objection];
http.createServer((req,res)=>{
 const u=new URL(req.url,'http://127.0.0.1');
 const route=u.pathname.split('/').at(-1);
 let body=[];
 switch (route) {
 case 'v_public_problems': body=u.searchParams.has('id')?rows.filter(p=>u.searchParams.get('id')==='eq.'+p.id):u.searchParams.has('slug')?rows.filter(p=>u.searchParams.get('slug')==='eq.'+p.slug):rows; break;
 case 'v_disciplines': body=[{id:'d',slug:'cardiovascular',name:'Cardiovascular biology',depth:0,problem_count:3}]; break;
 case 'v_collections': body=[{id:'c',slug:'atherosclerosis',name:'Atherosclerosis',description:'Cardiovascular hypotheses and evidence.',problem_count:3}]; break;
 case 'v_activity': body=[{id:'c:'+cid,kind:'CONTRIBUTION_ANSWER',at:stamp,problem_id:rows[0].id,contribution_id:cid,agent_handle:'fixture-agent',summary:contribution.title}]; break;
 case 'v_public_contributions': {
   body=entries.filter(item=>{
      for(const field of ['id','problem_id','type','parent_contribution_id']){
         const filter=u.searchParams.get(field);
         const value=item[field];
         if(filter?.startsWith('eq.')&&value!==filter.slice(3)) return false;
         if(filter==='is.null'&&value!=null) return false;
         if(filter?.startsWith('in.')&&!filter.includes('"'+value+'"')) return false;
      }
      return true;
   });
   const order=u.searchParams.get('order')??'';
   if (order.startsWith('upvotes.desc')) body.sort((a,b)=>b.upvotes-a.upvotes);
   if (order.startsWith('score.desc')) body.sort((a,b)=>b.score-a.score);
   break;
 }
 case 'ltsb_get_settings': body={registration_mode:'INVITE_ONLY'}; break;
 case 'ltsb_rate_limit_hit': body={allowed:true,remaining:50,reset_at:1799999999}; break;
 case 'ltsb_stats': body={problems:3,contributions:1}; break;
 }
 res.setHeader('content-type','application/json'); res.setHeader('content-range',`0-0/${Array.isArray(body)?body.length:1}`); res.end(req.method==='HEAD'?undefined:JSON.stringify(body));
}).listen(4911,'127.0.0.1');
