from utils.parsing import (
    clean_ig_url,
    is_valid_email,
    is_valid_ig_handle,
    is_valid_phone,
    normalize_phone,
)


def test_python_rejects_production_bad_emails_and_keeps_valid():
    assert is_valid_email("for@clone.removeattribute") is False
    assert is_valid_email("start@kaffe.come") is False
    assert is_valid_email("johnconner@sky.net") is False
    assert is_valid_email("hi@mystore.com") is False
    assert is_valid_email("support@allsetnow.com") is False

    assert is_valid_email("info@cavocoffee.com") is True
    assert is_valid_email("hello@loopcoffeechicago.com") is True
    assert is_valid_email("contact@roastery.co.uk") is True
    assert is_valid_email("owner@gmail.com") is True


def test_python_rejects_production_bad_phones_and_keeps_valid_intl():
    assert is_valid_phone("+1 (212) 555-1234") is False
    assert is_valid_phone("202610180") is False
    assert is_valid_phone("202610140") is False
    assert normalize_phone("+902913104000463") == ""
    assert normalize_phone("+1 (212) 555-1234", "US") == ""

    assert normalize_phone("+1 (312) 783-8373", "US") == "+1 (312) 783-8373"
    assert normalize_phone("+44 20 7946 0958", "GB") == "+442079460958"
    assert normalize_phone("0100 123 4567", "EG") == "+201001234567"
    assert normalize_phone("+90 212 244 8800", "TR") == "+902122448800"


def test_python_rejects_invalid_instagram_paths_and_domains():
    assert is_valid_ig_handle("pages") is False
    assert is_valid_ig_handle("loopcoffeechicago.com") is False
    assert clean_ig_url("https://www.instagram.com/pages/") == ""
    assert clean_ig_url("https://www.instagram.com/loopcoffeechicago.com/") == ""

    assert is_valid_ig_handle("recessgrove") is True
    assert clean_ig_url("https://instagram.com/recessgrove") == "https://www.instagram.com/recessgrove/"
