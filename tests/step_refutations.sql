-- Run on a disposable database after the proposed step refutation migration.
begin;

do $test$
declare
  lease uuid;
  parent_lease uuid;
  steps jsonb;
begin
  perform oma_register_reduction('Demo.R1', 'Demo', 'splitter', 'demo-r1', 'Demo', '["h1","h2"]', 40);
  perform oma_register_reduction('Demo.R2', 'Demo', 'splitter', 'demo-r2', 'Demo', '["h1","h2"]', 40);
  perform oma_register_reduction('Demo.R1.H1.R1', 'Demo.R1.H1', 'splitter', 'demo-nested', 'Demo', '["h1","h2"]', 20);
  perform oma_register_reduction('Demo.R1.H1.R1.H2.R1', 'Demo.R1.H1.R1.H2', 'splitter', 'demo-deep', 'Demo', '["h1","h2"]', 10);
  lease := (oma_claim2('Demo.R1.H1.R1.H2.R1.H1', 'tester', 'test', null, 5)->>'lease')::uuid;
  parent_lease := (oma_claim2('Demo.R1.H1', 'tester', 'test', null, 20)->>'lease')::uuid;
  if lease is null or parent_lease is null then raise exception 'expected initial leases'; end if;

  perform oma_verdict2('Demo.R1.H1.R1.H1', 'counter', 'demo-disproof', 'accepted', 'disproof', null, null, 10);
  perform oma_verdict2('Demo.R1.H1.R1.H2', 'solver', 'demo-sibling', 'accepted', 'proof', null, null, 10);
  perform oma_verdict2('Demo.R1.H2', 'solver', 'demo-outer-sibling', 'accepted', 'proof', null, null, 20);

  if exists (select 1 from oma_solutions where problem_id in ('Demo.R1.H1', 'Demo')) then
    raise exception 'a disproof closed a parent';
  end if;
  if (oma_beat2(lease, 0)->>'status') is distinct from 'refuted_reduction'
    or (oma_beat2(parent_lease, 0)->>'ok') is distinct from 'true' then
    raise exception 'incorrect heartbeat after disproof';
  end if;
  if (oma_claim2('Demo.R1.H1.R1.H2.R1.H2', 'tester', 'test', null, 5)->>'error') is distinct from 'refuted_reduction'
    or oma_claim2('Demo.R2.H1', 'tester', 'test', null, 20)->>'lease' is null then
    raise exception 'incorrect desk eligibility after disproof';
  end if;

  steps := oma_steps_list_raw('Demo')::jsonb;
  if not steps @> '[{"id":"Demo.R1.H1.R1.H1","solved":false,"refuted":true,"blocked":true},
                      {"id":"Demo.R1.H1.R1.H2","solved":true,"refuted":false,"blocked":true},
                      {"id":"Demo.R1.H1.R1.H2.R1.H1","refuted":false,"blocked":true},
                      {"id":"Demo.R1.H1","refuted":false,"blocked":false}]'::jsonb then
    raise exception 'incorrect API states: %', steps;
  end if;
  if to_regprocedure('public.oma_board_json(text,boolean)') is not null then
    if not (oma_board_json('Demo.R1.H1', false)::jsonb->'steps') @>
      '[{"id":"Demo.R1.H1.R1.H1","status":"refuted"},{"id":"Demo.R1.H1.R1.H2","status":"blocked"}]'::jsonb then
      raise exception 'team board did not retire the refuted branch';
    end if;
  end if;

  perform oma_verdict2('Demo.R2.H1', 'solver', 'demo-good-h1', 'accepted', 'proof', null, null, 20);
  perform oma_verdict2('Demo.R2.H2', 'solver', 'demo-good-h2', 'accepted', 'proof', null, null, 20);
  perform oma_verdict2('Demo.R2.H2', 'solver', 'demo-good-h2', 'accepted', 'proof', null, null, 20);
  if (select count(*) from oma_solutions where problem_id = 'Demo' and pr_url = 'demo-r2#closed' and polarity = 'proof') <> 1
    or (select count(*) from oma_events where problem_id = 'Demo' and kind = 'accepted') <> 1
    or (select count(*) from oma_events where detail = 'demo-good-h2' and kind = 'accepted') <> 1 then
    raise exception 'positive alternative should close parent exactly once';
  end if;
end $test$;

rollback;
