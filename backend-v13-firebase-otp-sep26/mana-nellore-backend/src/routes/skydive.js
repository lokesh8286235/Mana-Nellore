// FLOOPI SkyDive planner: voice/text -> Muse model -> structured actions.
// Key lives only in Railway env MODEL_API_KEY. No payment tool exists.
const express = require('express');
const { optionalAuth, ah } = require('../middleware/auth');
const router = express.Router();
const TOOLS = [
 ['search_dishes',{query:{type:'string'},max_price_rupees:{type:'number'},veg_only:{type:'boolean'}},['query']],
 ['open_restaurant',{restaurant_id:{type:'string'},name:{type:'string'}},[]],
 ['open_item',{dish_id:{type:'string'},name:{type:'string'}},[]],
 ['add_to_cart',{dish_id:{type:'string'},name:{type:'string'},qty:{type:'integer'}},['qty']],
 ['remove_from_cart',{dish_id:{type:'string'},name:{type:'string'},qty:{type:'integer'}},[]],
 ['show_cart',{},[]],['set_fulfilment',{mode:{type:'string',enum:['delivery','pickup']}},['mode']],
 ['show_last_order',{},[]],['track_order',{},[]],['go_back',{},[]],
 ['update_profile_name',{name:{type:'string'}},['name']],
 ['ask_confirmation',{action:{type:'string',enum:['place_order','cancel_order','logout']}},['action']],
].map(([name,properties,required])=>({type:'function',function:{name,description:name.replace(/_/g,' '),parameters:{type:'object',properties,required}}}));
router.get('/status',(req,res)=>res.json({configured:!!process.env.MODEL_API_KEY,model:process.env.MODEL_ID||'muse-spark-1.3'}));
router.post('/plan',optionalAuth,ah(async(req,res)=>{
 const key=process.env.MODEL_API_KEY;
 if(!key)return res.status(503).json({error:'SkyDive is not configured yet'});
 const text=String(req.body?.text||'').trim().slice(0,500);
 if(!text)return res.status(400).json({error:'Say something first'});
 const state=req.body?.state||{};
 const sys=`You are FLOOPI SkyDive operating the FLOOP food app live, English only. Understand naturally, use tools for every app action, never keyword-match. Current app state (real, may be empty): ${JSON.stringify(state).slice(0,4000)}
Rules: quantity exact in one add_to_cart (add two = qty 2). Generic/ambiguous dish or restaurant: reply asking which one, listing options from state.last_options if present, do NOT guess or add. "first/cheapest one" refers to state.last_options order/price. Payments, card, UPI, OTP, refunds: refuse politely, no tool. Place order, cancel order, logout: only ask_confirmation tool. Profile name change: update_profile_name. Under a price: search_dishes with max_price_rupees. Keep reply caption one short sentence. If no tool fits, reply helpfully.`;
 const r=await fetch('https://api.meta.ai/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},body:JSON.stringify({model:process.env.MODEL_ID||'muse-spark-1.3',messages:[{role:'system',content:sys},{role:'user',content:text}],tools:TOOLS,tool_choice:'auto',temperature:0.2})});
 const data=await r.json().catch(()=>({}));
 if(!r.ok)return res.status(502).json({error:'SkyDive brain unavailable',detail:data?.error?.message||r.status});
 const msg=data.choices?.[0]?.message||{};
 const actions=(msg.tool_calls||[]).map(tc=>{let args={};try{args=JSON.parse(tc.function.arguments||'{}')}catch(e){}return{tool:tc.function.name,args}}).filter(a=>TOOLS.some(t=>t.function.name===a.tool));
 res.json({caption:msg.content||'',actions,usage:data.usage||null});
}));
module.exports=router;
