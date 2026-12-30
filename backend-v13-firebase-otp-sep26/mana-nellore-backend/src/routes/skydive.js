// FLOOPI planner: voice -> Muse Ember model -> structured actions.
// Key lives only in Railway env MODEL_API_KEY (FLOOPI also accepted). No payment tool exists.
const KEY=()=>process.env.MODEL_API_KEY||process.env.FLOOPI||process.env.FLOOPI_API_KEY||'';
// Speed: primary model first; ONLY on access/5xx failure fall through to the
// next model so a flaky model-access flap never leaves the task undone.
const express = require('express');
const https = require('https');
const { optionalAuth, ah } = require('../middleware/auth');
const router = express.Router();
const MODEL = () => process.env.MODEL_ID || 'muse-ember-1.1';
const agent = new https.Agent({keepAlive:true,maxSockets:4,keepAliveMsecs:30000});
function postModel(key,body){
 return new Promise((resolve,reject)=>{
  const payload=JSON.stringify(body);
  const req=https.request({hostname:'api.meta.ai',path:'/v1/chat/completions',method:'POST',agent,
   headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),Authorization:'Bearer '+key}},res=>{
   let buf='';res.on('data',c=>buf+=c);res.on('end',()=>{let d={};try{d=JSON.parse(buf)}catch(e){}resolve({ok:res.statusCode>=200&&res.statusCode<300,status:res.statusCode,data:d})});
  });
  req.setTimeout(8000,()=>req.destroy(new Error('timeout')));
  req.on('error',reject);req.end(payload);
 });
}
function warm(){const key=KEY();if(!key)return;
 const req=https.request({hostname:'api.meta.ai',path:'/v1/models',method:'GET',agent,headers:{Authorization:'Bearer '+key}},res=>{res.resume()});
 req.setTimeout(5000,()=>req.destroy());req.on('error',()=>{});req.end();}
warm();setInterval(warm,240000).unref?.();
const T=(name,description,properties,required)=>({type:'function',function:{name,description,parameters:{type:'object',properties,required:required||[]}}});
const S={type:'string'},N={type:'number'},I={type:'integer'},B={type:'boolean'};
const TOOLS=[
 T('search_dishes','Find/show dishes, all constraints',{query:S,max_price_rupees:N,veg_only:B,sort:{type:'string',enum:['cheapest','rating']},exclude:S},['query']),
 T('open_restaurant','Open restaurant name/id/first',{restaurant_id:S,name:S}),
 T('open_item','Open dish',{dish_id:S,name:S}),
 T('add_to_cart','Add qty in ONE action; add two=qty2; another_restaurant=true adds an item from a different restaurant than the cart',{dish_id:S,name:S,restaurant_name:S,qty:I,another_restaurant:B},['qty']),
 T('set_quantity','Exact cart qty; make-it-three=qty3; 0 removes',{dish_id:S,name:S,qty:I},['qty']),
 T('remove_from_cart','Remove qty or all',{dish_id:S,name:S,qty:I}),
 T('clear_cart','Delete/clear the whole cart, remove everything from cart',{}),
 T('navigate','Open screen',{to:{type:'string',enum:['cart','checkout','last_order','track','profile','back','favourites','offers','addresses','home','orders','support']}},['to']),
 T('scroll_page','Scroll the current screen live: down/up/top/bottom; times=pages. Use for scroll down/up, show more, next options, go below/above. NEVER search again for a scroll sentence',{direction:{type:'string',enum:['down','up','top','bottom']},times:I},['direction']),
 T('open_another_restaurant','Search/open a different restaurant than the cart/last one, remember its menu so add-it works next',{}),
 T('set_fulfilment','Delivery/pickup',{mode:{type:'string',enum:['delivery','pickup']}},['mode']),
 T('update_profile_name','Change name',{name:S},['name']),
 T('ask_confirmation','Confirm place/cancel/logout',{action:{type:'string',enum:['place_order','cancel_order','logout']}},['action']),
];
router.get('/status',(req,res)=>res.json({configured:!!KEY(),model:MODEL()}));
router.post('/plan',optionalAuth,ah(async(req,res)=>{const t0=Date.now();
 const key=KEY();
 if(!key)return res.status(503).json({error:'Floopi is not configured yet'});
 const text=String(req.body?.text||'').trim().slice(0,500);
 if(!text)return res.status(400).json({error:'Say something first'});
 const state=req.body?.state||{};
 const history=(Array.isArray(state.history)?state.history:[]).slice(-8)
  .filter(h=>h&&(h.role==='user'||h.role==='assistant')&&typeof h.content==='string')
  .map(h=>({role:h.role,content:h.content.slice(0,160)}));
 const slim={screen:state.screen,logged_in:!!state.logged_in,
  cart:(Array.isArray(state.cart)?state.cart:[]).slice(0,8).map(i=>({id:i.id,name:i.name,qty:i.qty,rest:i.rest_name||i.restaurant_name})),
  search:state.search||null,fulfilment:state.fulfilment||'delivery',cart_restaurant_ids:state.cart_restaurant_ids||[],last_action:state.last_action||'',scroll_index:state.scroll_index||0,visible_options:(Array.isArray(state.visible_options)?state.visible_options:[]).slice(0,4).map(o=>({dish_id:o.dish_id,name:o.name,restaurant_name:o.restaurant_name,price_rupees:o.price_rupees})),last_options:(Array.isArray(state.last_options)?state.last_options:[]).slice(0,12).map(o=>({dish_id:o.dish_id,name:o.name,restaurant_id:o.restaurant_id,restaurant_name:o.restaurant_name,price_rupees:o.price_rupees,veg:o.veg}))};
 const sys=`You are Floopi operating the FLOOP food app live, English only. Understand full natural sentences, act with tools, never keyword-match. State: ${JSON.stringify(slim).slice(0,1600)}
Emit EVERY tool the sentence needs in order in one response (open+add, remove+show cart). Add sentences always add_to_cart, never search alone; remove always remove_from_cart/set_quantity. Add two=one add qty2. Correction make-it-three=set_quantity qty3 not add. First/cheapest/that/it use last_options/cart, pass dish_id when known. Think like a human using the search screen: every constraint becomes a VISIBLE search filter. under/below/within/less than/upto 1000=max_price_rupees1000 (never put price words in query), veg only=veg_only, non-veg only=veg_only false omit, not/no/without biryani=exclude, cheapest/lowest price/lowest cost/least expensive/most affordable/budget friendly=sort cheapest, top rated/best rated/highest rated/most popular rated=sort rating, named restaurant=restaurant_name. Follow-ups change ONLY what they name and keep the rest from state.search: 'make it under 300'/'only under 300'/'cheaper' keep query+diet, set new max_price; 'only veg' keep query+price, veg_only true; 'remove the price filter'/'show all prices' keep query, max_price_rupees 0; 'clear filters' keep query, max_price_rupees 0, no veg/exclude. A new dish name resets filters unless sentence repeats them. Generic/ambiguous: ask which, list last_options, never guess/add. Greeting/question: friendly caption, no tool. Payments/card/UPI/OTP/refunds: refuse, no tool. Place/cancel/logout: ask_confirmation only. Numbers: quantity vs price vs people vs time by role; remove never adds. Negation exact. Family/party: people count missing->ask people first, no tool; people AND budget both given->search_dishes meal options with max_price_rupees=budget divided by people (per-person dish budget), caption states total and per-person, never ask which dish, never auto-add unless sentence says add. Quote/price question adds nothing. Self-correction mid-sentence ('add dosa, no wait, idli'): ONLY the final corrected item/action happens, the replaced one never happens. 'Wait/stop/hold on' alone: no tool, acknowledge paused. Allergy/ingredient safety: never guarantee safe; say it cannot be confirmed here and to check with the restaurant; no add. 'Add everything/all of those except X': add_to_cart once for EACH other last_option, never X. Favourites->navigate favourites; offers/coupons->navigate offers; my addresses->navigate addresses; home->navigate home; support/help with an issue->navigate support. Want/craving/feel-like/show/what-is-available: search and show options first, never auto-add; explicit add/put in cart/get me X to cart: add. Reorder/same again with last order context: navigate last_order unless a named dish is clear to add. SCROLL: 'scroll down/up', 'go down/up', 'show more', 'more options', 'next', 'below/above' -> scroll_page ONLY, never search_dishes again, never re-type the query. 'Scroll down twice'->scroll_page{down,times:2}. 'Scroll to top/bottom'->scroll_page{top/bottom}. After scrolling, state.visible_options are the dishes now on screen: 'add it/this one/that one' after a scroll -> add_to_cart with the FIRST visible_option dish_id, no search. 'Add the second/third/fourth one' -> add_to_cart dish_id of that numbered last_option/visible_option, no search. A named dish that is already in last_options/visible_options (e.g. options shown, then 'add chicken tandoori biryani') -> add_to_cart that exact dish_id ONLY, never search_dishes again. Only search when the dish is NOT in the options already shown. Delete/clear/empty my cart, remove everything/all items from cart -> clear_cart ONLY (not remove_from_cart). Delete/remove a named dish -> remove_from_cart that dish. Natural scroll phrases: 'keep scrolling','scroll a little/more/further down','go further down','continue down'->scroll_page down; 'back to top'->scroll_page top. 'Lowest cost biryani'->search_dishes{query:biryani,sort:cheapest}; 'highest rated dosa'->search_dishes{query:dosa,sort:rating}. Caption one short sentence.
Examples: Find biryani->search_dishes{query:biryani}; Search for biryani and add it to cart->search_dishes{query:biryani}+add_to_cart{name:biryani,qty:1} BOTH tools in this one response, never search alone when the sentence also says add; search dosa and add two->search_dishes{query:dosa}+add_to_cart{name:dosa,qty:2}; find chicken biryani under 300 and add it->search_dishes{query:chicken biryani,max_price_rupees:300}+add_to_cart{name:chicken biryani,qty:1}; search for paneer then add the first one->search_dishes{query:paneer}+add_to_cart{name:paneer,qty:1};  Open Asli and add two chicken biryanis->open_restaurant+add_to_cart{qty:2}; Remove one->remove_from_cart{qty:1}; No make it three->set_quantity{qty:3}; Search for biryani under 1,000->search_dishes{query:biryani,max_price_rupees:1000}; biryani below five hundred rupees->search_dishes{query:biryani,max_price_rupees:500}; veg biryani under 300 cheapest first->search_dishes{query:biryani,veg_only:true,max_price_rupees:300,sort:cheapest}; top rated dosa under 200->search_dishes{query:dosa,max_price_rupees:200,sort:rating}; [state.search q=biryani max=1000] make it under 300->search_dishes{query:biryani,max_price_rupees:300}; [state.search q=biryani max=300] only veg->search_dishes{query:biryani,max_price_rupees:300,veg_only:true}; [state.search q=biryani max=300] remove price filter->search_dishes{query:biryani,max_price_rupees:0}; Veg under 200 not biryani->search_dishes{query:food,veg_only:true,max_price_rupees:200,exclude:biryani}; Cheapest chicken biryani->search_dishes{query:chicken biryani,sort:cheapest}; Show cart->navigate{to:cart}; Go to checkout->navigate{to:checkout}; No change it to pickup->set_fulfilment{pickup} (stay on checkout, switch mode live); Search for another restaurant->open_another_restaurant; [another restaurant opened] add it->add_to_cart first last_option qty1; Add an item from another restaurant->add_to_cart{another_restaurant:true,qty:1}; Go back->navigate{to:back}; sequence add it to cart, go back, search another restaurant, add it, go to checkout, change to pickup, add item from another restaurant = those 7 tools across the turns, each turn remembers cart/search/last_options/fulfilment from state; Pickup->set_fulfilment{pickup}; Track->navigate{to:track}; craving spicy->search_dishes{query:spicy}; remove one with cart item->remove_from_cart{qty:1} always emit tool; [state.search q=biryani] apply filters of under thousand->search_dishes{query:biryani,max_price_rupees:1000}; [state.search q=biryani max=1000,last_options first dish_id X] add it to cart->add_to_cart{dish_id:X,qty:1}; add the cart/add it->add_to_cart first last_option qty1; NEVER say done/adding/searching without emitting the tool; an explicit add of a named dish ALWAYS emits add_to_cart in this response (the app resolves the exact dish), never caption-only; Pay by UPI->refuse no tool; Hi->greeting no tool. Scroll examples: [just searched chicken biryani, options on screen] scroll down->scroll_page{down} ONLY, NEVER search_dishes again, the options are already shown; scroll down->scroll_page{down}; scroll up->scroll_page{up}; show more options->scroll_page{down}; scroll down and add it->scroll_page{down}+add_to_cart first visible_option; [visible_options first dish_id Y] add this one->add_to_cart{dish_id:Y,qty:1}; [last_options: 1 Chicken dum, 2 Chicken tandoori biryani] add chicken tandoori biryani->add_to_cart{dish_id of option 2} ONLY no search; add the second one->add_to_cart second last_option dish_id; scroll to the top->scroll_page{top}.`;
 let r=null,usedModel=MODEL(),lastErr='';
 const payload={model:MODEL(),messages:[{role:'system',content:sys},...history,{role:'user',content:text}],tools:TOOLS,tool_choice:'auto',temperature:0,reasoning_effort:'minimal',max_tokens:400,parallel_tool_calls:true};
 const MODELS=[...new Set([MODEL(),'muse-ember-1.1','muse-spark-1.3','muse-ember-1.0'])];
 for(const m of MODELS){
  for(let attempt=0;attempt<2;attempt++){
   try{const rr=await postModel(key,{...payload,model:m});
    if(rr.ok){r=rr;usedModel=m;break}
    lastErr=(rr.data&&rr.data.error&&rr.data.error.message)||String(rr.status);
    // access flap: one short retry on primary, then next model immediately
    if(attempt===0&&m===MODELS[0]){await new Promise(z=>setTimeout(z,450));continue}
    break;
   }catch(e){lastErr=String(e&&e.message||e);if(attempt===0){await new Promise(z=>setTimeout(z,350));continue}break}
  }
  if(r)break;
 }
 if(!r)return res.status(502).json({error:'Floopi brain unavailable',detail:lastErr,latency_ms:Date.now()-t0});
 const data=r.data||{};
 let msg=data.choices?.[0]?.message||{};
 const parse=m=>(m.tool_calls||[]).map(tc=>{let args={};try{args=JSON.parse(tc.function.arguments||'{}')}catch(e){}return{tool:tc.function.name,args}}).filter(a=>TOOLS.some(t=>t.function.name===a.tool));
 let actions=parse(msg);
 // Completeness guard: caption must not promise an action the tools do not
 // carry (e.g. "Searching and adding" with only search_dishes, or no tools).
 // Deterministic check only; the model re-decides on retry.
 const promised=cap=>{const c=String(cap||'').toLowerCase();const need=[];
  if(/search|finding|looking/.test(c))need.push('search_dishes');
  if(/adding|add .*cart|added/.test(c))need.push('add_to_cart');
  if(/removing|removed/.test(c))need.push('remove_from_cart');
  if(/opening|opened/.test(c)&&!/search/.test(c))need.push('open_restaurant');
  if(/scroll/.test(c))need.push('scroll_page');
  return need};
 for(let guard=0;guard<3;guard++){
  const cap=String(msg.content||'');
  if(/(cannot|can't|refuse|payment|upi|otp|card|which one|how many)/i.test(cap))break;
  const need=promised(cap);
  const have=new Set(actions.map(a=>a.tool));
  const missing=need.filter(t=>!have.has(t)&&!(t==='remove_from_cart'&&have.has('set_quantity')));
  const scrollSentence=/^\s*(please\s+)?(scroll|go|move)\s+(down|up|to\s+(the\s+)?(top|bottom))\b/i.test(text)||/^\s*(show\s+more|more\s+options|next\s+options)\s*[.!]?\s*$/i.test(text);
  if(scrollSentence&&!have.has('scroll_page')&&!missing.includes('scroll_page'))missing.push('scroll_page');
  const emptyPromise=!actions.length&&/(adding|removing|opening|searching|updating|switching|applying|filter|added|done|got it)/i.test(cap);
  if(!missing.length&&!emptyPromise)break;
  try{const r2=await postModel(key,{model:usedModel,messages:[{role:'system',content:sys+' Your last reply promised '+(missing.join(' + ')||'an action')+' but did not emit every tool. Emit EVERY tool the full sentence needs, in order, in this one response (search AND add means search_dishes then add_to_cart).'},{role:'user',content:text}],tools:TOOLS,tool_choice:'required',temperature:0,reasoning_effort:'minimal',max_tokens:400,parallel_tool_calls:true});
  if(!r2.ok)break;
  const m2=r2.data.choices?.[0]?.message||{};const a2=parse(m2);
  const have2=new Set(a2.map(a=>a.tool));
  if(a2.length&&missing.every(t=>have2.has(t)||(t==='remove_from_cart'&&have2.has('set_quantity')))){msg=m2;actions=a2}
  else if(a2.length>actions.length){msg=m2;actions=a2}
  else if(guard===2&&!actions.length){msg={content:'Say that once more and I will do it live.'};actions=[]}
  else continue;
  }catch(e){break}
 }
 const NAV={cart:'show_cart',checkout:'show_checkout',last_order:'show_last_order',track:'track_order',profile:'show_profile',back:'go_back',favourites:'show_favourites',offers:'show_offers',addresses:'show_addresses',home:'show_home',orders:'show_orders',support:'show_support'};
 actions=actions.map(a=>a.tool==='navigate'?{tool:NAV[a.args.to]||'show_cart',args:{}}:a);
 res.json({caption:msg.content||'',actions,model:usedModel,usage:data.usage||null,latency_ms:Date.now()-t0});
}));
module.exports=router;
