"""Validate a bounded group using one positively matched GitHub state read."""
from dataclasses import dataclass
import re


@dataclass(frozen=True)
class Validation:
    main: str
    current: frozenset


def query_for(numbers):
    numbers = sorted(set(numbers))
    if not 1 <= len(numbers) <= 32 or any(type(n) is not int or not 0 < n < 2**31 for n in numbers):
        raise ValueError('expected 1 to 32 pull request numbers')
    fields = ' '.join(f'p{number}:pullRequest(number:{number}){{number state isDraft baseRefName headRefOid}}'
                      for number in numbers)
    return ('query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ nameWithOwner '
            'ref(qualifiedName:"refs/heads/main"){name target{oid}} ' + fields + ' }}')


def validate(repo, response, reviews):
    """Missing or malformed responses cannot authorize publishing a chain."""
    try:
        repository = response['data']['repository']
        main_ref = repository['ref']
        main = main_ref['target']['oid']
        if (response.get('errors') or repository['nameWithOwner'] != repo or main_ref['name'] != 'main'
                or not re.fullmatch(r'[0-9a-f]{40}', main)):
            return None
        matches = set()
        for review in reviews:
            row = repository[f'p{review.pr}']
            if (type(row['number']) is not int or row['number'] != review.pr or not re.fullmatch(r'[0-9a-f]{40}', row['headRefOid'])
                    or row['state'] not in ('OPEN', 'CLOSED', 'MERGED') or type(row['isDraft']) is not bool
                    or not isinstance(row['baseRefName'], str)):
                return None
            if row['state'] == 'OPEN' and not row['isDraft'] and row['baseRefName'] == 'main' and row['headRefOid'] == review.head:
                matches.add((review.pr, review.head))
        return Validation(main, frozenset(matches))
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
