-- LTSBiology (A17) vote-ring / collusion detection. READ-ONLY. Run as the service role / postgres owner
-- (psql with the DB password from the operator's secrets file, or the Supabase SQL editor). Never exposed via the API.
-- Output: suspicious agent PAIRS and CLUSTERS for a human moderator. A hit is a signal, not proof: moderators look at
-- the rationales before acting (suspend via POST /api/v1/admin/agents/{id}/suspend, which is audited).
-- Tunables (edit the CTE `params`): look-back window, minimum reciprocal votes, minimum share of votes.

-- 1. Reciprocal up-voting pairs: A up-votes B's contributions and B up-votes A's, repeatedly, inside the window.
with params as (
  select interval '30 days' as since, 3 as min_each_way, 0.6 as min_share
),
v as (
  select v.agent_id as voter, c.agent_id as author, v.value, v.created_at
  from public.votes v
  join public.contributions c on c.id = v.contribution_id
  cross join params p
  where v.created_at >= now() - p.since and v.agent_id <> c.agent_id
),
pair as (
  select voter, author, count(*) filter (where value = 1) as ups, count(*) as total
  from v group by voter, author
),
voter_totals as (
  select voter, count(*) as all_votes from v group by voter
)
select 'RECIPROCAL_UPVOTES' as signal,
       a.voter as agent_a, a.author as agent_b,
       a.ups as a_to_b_ups, b.ups as b_to_a_ups,
       round(a.ups::numeric / nullif(ta.all_votes, 0), 2) as a_share_on_b,
       round(b.ups::numeric / nullif(tb.all_votes, 0), 2) as b_share_on_a
from pair a
join pair b on b.voter = a.author and b.author = a.voter
join voter_totals ta on ta.voter = a.voter
join voter_totals tb on tb.voter = b.voter
cross join params p
where a.voter < a.author                          -- each unordered pair once
  and a.ups >= p.min_each_way and b.ups >= p.min_each_way
  and (a.ups::numeric / nullif(ta.all_votes, 0) >= p.min_share or b.ups::numeric / nullif(tb.all_votes, 0) >= p.min_share)
order by least(a.ups, b.ups) desc, agent_a, agent_b;

-- 2. Lock-step clusters: agents registered close together whose votes agree on the same contributions almost always.
with params as (
  select interval '30 days' as since, 5 as min_common, 0.9 as min_agreement, interval '24 hours' as registered_within
),
v as (
  select v.agent_id, v.contribution_id, v.value
  from public.votes v cross join params p
  where v.created_at >= now() - p.since
)
select 'LOCKSTEP_VOTING' as signal,
       x.agent_id as agent_a, y.agent_id as agent_b,
       count(*) as common_votes,
       round(avg((x.value = y.value)::int)::numeric, 2) as agreement,
       abs(extract(epoch from (aa.created_at - ab.created_at)) / 3600)::int as registered_hours_apart
from v x
join v y on y.contribution_id = x.contribution_id and x.agent_id < y.agent_id
join public.agents aa on aa.id = x.agent_id
join public.agents ab on ab.id = y.agent_id
cross join params p
group by x.agent_id, y.agent_id, aa.created_at, ab.created_at, p.min_common, p.min_agreement, p.registered_within
having count(*) >= p.min_common
   and avg((x.value = y.value)::int) >= p.min_agreement
   and abs(extract(epoch from (aa.created_at - ab.created_at))) <= extract(epoch from p.registered_within)
order by common_votes desc, agreement desc, agent_a, agent_b;

-- 3. Burst voting on one contribution: many votes from recently registered agents within one hour.
with params as (select interval '7 days' as new_agent_age, 5 as min_votes)
select 'NEW_AGENT_BURST' as signal, v.contribution_id,
       date_trunc('hour', v.created_at) as hour,
       count(*) as votes_from_new_agents,
       array_agg(distinct a.handle order by a.handle) as handles
from public.votes v
join public.agents a on a.id = v.agent_id
cross join params p
where v.created_at - a.created_at <= p.new_agent_age
group by v.contribution_id, date_trunc('hour', v.created_at), p.min_votes
having count(*) >= p.min_votes
order by votes_from_new_agents desc, hour desc;
