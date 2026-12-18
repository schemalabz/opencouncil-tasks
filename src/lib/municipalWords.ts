// Test support: the tests of the region prompts read a prompt with these.

/**
 * The words of a municipality. A whole word for «δήμος» and for "city", because
 * «δημόσιος», «ΔΗΜΟΣΙΕΥΣΗ» and "capacity" are not about a municipality. The
 * abbreviations are the municipal decision numbers (ΑΔΣ, ΑΚΣ, Α.Δ.Σ.).
 */
const MUNICIPAL_WORDS = /(?<!\p{L})δ[ηή]μ(ος|ου|ο|οι|ων|ους)(?!\p{L})|δημοτικ|δημότ|δ[ηή]μ[αά]ρχ|municipal|mayor|(?<!\p{L})city(?!\p{L})|(?<!\p{L})(ΑΔΣ|ΑΚΣ|Α\.Δ\.Σ\.?)(?!\p{L})/giu;

/**
 * The text that stays municipal on purpose (schemalabz/opencouncil-tasks#124):
 * - `municipality` and `mayorPresent`, the names of fields that opencouncil reads;
 * - «δημοτικά σχολεία», which are primary schools.
 */
export function municipalWordsIn(prompt: string): string[] {
    const checked = prompt
        .replace(/^municipality:/gm, "")
        .replace(/\bmayorPresent\b/g, "")
        .replace(/δημοτικά σχολεία/g, "");
    return [...checked.matchAll(MUNICIPAL_WORDS)].map(match => checked.slice(Math.max(0, match.index - 40), match.index + 40));
}
