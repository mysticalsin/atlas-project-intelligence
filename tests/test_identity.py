

def test_audience_is_one_uuid_in_either_case_only():
    from atlas_voice.identity import _same_audience
    cid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    assert _same_audience(cid.upper(), cid)
    for other in ('{' + cid + '}', 'urn:uuid:' + cid, cid.replace('-', ''), 'api://' + cid, None, 5):
        assert not _same_audience(other, cid), other
