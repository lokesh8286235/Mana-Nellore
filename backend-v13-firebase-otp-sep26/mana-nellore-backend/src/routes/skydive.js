// FLOOPI SkyDive planner: voice/text -> Muse Ember model -> structured actions.
// Key lives only in Railway env MODEL_API_KEY. No payment tool exists.
const express = require('express');
const { optionalAuth, ah } = require('../middleware/auth');
const router = express.Router();
const MODEL = () => process.env.MODEL_ID || 'muse-ember-1.1';
const TOOLS = [
 ['search_dishes','Search real dishes and show results. Use for find/show/want/craving sentences, with every constraint: max price, veg only, cheapest sort, excluded food.',{query:{type:'string',description:'dish or food words only, e.g. chicken biryani'},max_price_rupees:{type:'number'},veg_only:{type:'boolean'},sort:{type:'string',enum:['cheapest','rating']},exclude:{type:'string',description:'food the user said NOT to show'}},['query']],
 ['open_restaurant','Open a restaurant by name or id, or the first/cheapest from last_options.',{restaurant_id:{type:'string'},name:{type:'string'}},[]],
 ['open_item','Open one dish page.',{dish_id:{type:'string'},name:{type:'string'}},[]],
 ['add_to_cart','Add qty more of a dish to the cart in ONE action. Add two means qty 2.',{dish_id:{type:'string'},name:{type:'string'},restaurant_name:{type:'string'},qty:{type:'integer'}},['qty']],
 ['set_quantity','Set the cart quantity of a dish to exactly qty. Use for corrections like make it three instead of two, or change quantity to 1. qty 0 removes it.',{dish_id:{type:'string'},name:{type:'string'},qty:{type:'integer'}},['qty']],
 ['remove_from_cart','Remove qty of a dish from the cart, or all of it when qty is omitted.',{dish_id:{type:'string'},name:{type:'string'},qty:{type:'integer'}},[]],
 ['show_cart','Open the live cart screen.',{},[]],
 ['set_fulfilment','Switch the order to delivery or pickup.',{mode:{type:'string',enum:['delivery','pickup']}},['mode']],
 ['show_last_order','Show the customer last order.',{},[]],
 ['track_order','Show live tracking for the current order.',{},[]],
 ['show_profile','Open the customer profile screen.',{},[]],
 ['go_back','Go back one screen.',{},[]],
 ['update_profile_name','Change the signed-in customer name.',{name:{type:'string'}},['name']],
 ['ask_confirmation','Ask on-screen confirmation before place order, cancel order, or logout. Never do these directly.',{action:{type:'string',enum:['place_order','cancel_order','logout']}},['action']],
].map(([name,description,properties,required])=>({type:'function',function:{name,description,parameters:{type:'object',properties,required}}}));
router.get('/status',ah(async(req,res)=>{
 const key=process.env.MODEL_API_KEY;let models=null;
 if(key){try{const r=await fetch('https://api.meta.ai/v1/models',{headers:{Authorization:'Bearer '+key}});const d=await r.json().catch(()=>({}));models=(d.data||[]).map(m=>m.id).slice(0,30)}catch(e){models=['unavailable']}}
 res.json({configured:!!key,model:MODEL(),available_models:models});
}));
router.post('/plan',optionalAuth,ah(async(req,res)=>{const t0=Date.now();
 const key=process.env.MODEL_API_KEY;
 if(!key)return res.status(503).json({error:'SkyDive is not configured yet'});
 const text=String(req.body?.text||'').trim().slice(0,500);
 if(!text)return res.status(400).json({error:'Say something first'});
 const state=req.body?.state||{};
 const history=(Array.isArray(state.history)?state.history:[]).slice(-6)
   .filter(h=>h&&(h.role==='user'||h.role==='assistant')&&typeof h.content==='string')
   .map(h=>({role:h.role,content:h.content.slice(0,200)}));
 const slim={screen:state.screen,logged_in:!!state.logged_in,
  cart:(Array.isArray(state.cart)?state.cart:[]).slice(0,10).map(i=>({id:i.id,name:i.name,qty:i.qty,rest:i.rest_name||i.restaurant_name})),
  last_options:(Array.isArray(state.last_options)?state.last_options:[]).slice(0,8).map(o=>({dish_id:o.dish_id,name:o.name,restaurant_id:o.restaurant_id,restaurant_name:o.restaurant_name,price_rupees:o.price_rupees,veg:o.veg}))};
 const sys=`You are FLOOPI SkyDive operating the FLOOP food delivery app live, English only. The customer speaks in full natural sentences. Understand the whole sentence and act; never keyword-match and never reduce a sentence to a plain search when it asks for more.

Current real app state: ${JSON.stringify(slim).slice(0,2500)}

How to act:
- Emit EVERY tool call the sentence needs, in order, in this one response. "Open Asli and add two chicken biryanis" = open_restaurant AND add_to_cart. "Remove one and show my cart" = remove_from_cart AND show_cart. Never stop after the first action.
- Quantities: "add two" is one add_to_cart with qty 2. Corrections are set_quantity with the final number: cart has 2 and user says "no, make it three" = set_quantity qty 3, NOT add 3. "Remove one" from qty 2 = remove_from_cart qty 1.
- References use state: "the first one", "the cheapest one", "that", "it", "one more" refer to state.last_options or state.cart from this conversation. Pass the dish_id from state when you know it.
- Constraints all survive: under ₹300 or "three hundred rupees" = max_price_rupees 300. Veg only = veg_only true. "Not biryani" = exclude biryani. Cheapest = sort cheapest. Spicy/light/budget words go in the search query with the food.
- A named restaurant is the restaurant to use: pass restaurant_name on add_to_cart and name on open_restaurant exactly as said.
- Generic or ambiguous dish with no list shown yet ("add biryani"): search_dishes first so real options appear and ask which one; do not guess a restaurant. But a specific dish ("add two chicken biryanis") is added directly.
- Greetings and questions get a friendly caption and no tool. Never invent a dish, price, restaurant, or order that is not in state.
- Payments, card, UPI, OTP, refunds: refuse politely in the caption, no tool exists for them. Place order, cancel order, logout: only ask_confirmation. Profile name change: update_profile_name.
- Caption: one short sentence saying what you are doing, in plain English.`;
 const models=[...new Set([MODEL(),'muse-ember-1.1','muse-ember-1.0','muse-spark-1.3'])];
 let r,data,used=models[0];
 for(const m of models){
   used=m;
   r=await fetch('https://api.meta.ai/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({model:m,messages:[{role:'system',content:sys},...history,{role:'user',content:text}],tools:TOOLS,tool_choice:'auto',temperature:0,reasoning_effort:'minimal',max_completion_tokens:700})});
   data=await r.json().catch(()=>({}));
   if(r.ok)break;
   if(!/not found|no access|does not exist/i.test(String(data?.error?.message||'')))break;
 }
 if(!r.ok){
   // Chat Completions entitlement can lag the models list; Responses API is
   // the recommended surface, so try it before giving up.
   const flatTools=TOOLS.map(t=>({type:'function',name:t.function.name,description:t.function.description,parameters:t.function.parameters}));
   for(const m of models){
     used=m;
     r=await fetch('https://api.meta.ai/v1/responses',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({model:m,instructions:sys,input:[...history,{role:'user',content:text}],tools:flatTools,tool_choice:'auto',reasoning:{effort:'minimal'},max_output_tokens:700})});
     data=await r.json().catch(()=>({}));
     if(r.ok){
       const out=Array.isArray(data.output)?data.output:[];
       const actions=out.filter(o=>o.type==='function_call').map(o=>{let args={};try{args=JSON.parse(o.arguments||'{}')}catch(e){}return{tool:o.name,args}}).filter(a=>TOOLS.some(t=>t.function.name===a.tool));
       let caption=data.output_text||'';
       if(!caption){for(const o of out){if(o.type==='message'){for(const c of (o.content||[])){if(c.type==='output_text')caption+=c.text||''}}}}
       return res.json({caption,actions,model:used,usage:data.usage||null,latency_ms:Date.now()-t0});
     }
     if(!/not found|no access|does not exist/i.test(String(data?.error?.message||'')))break;
   }
   return res.status(502).json({error:'SkyDive brain unavailable',detail:data?.error?.message||r.status});
 }
 const msg=data.choices?.[0]?.message||{};
 const actions=(msg.tool_calls||[]).map(tc=>{let args={};try{args=JSON.parse(tc.function.arguments||'{}')}catch(e){}return{tool:tc.function.name,args}}).filter(a=>TOOLS.some(t=>t.function.name===a.tool));
 res.json({caption:msg.content||'',actions,model:used,usage:data.usage||null,latency_ms:Date.now()-t0});
}));
module.exports=router;
