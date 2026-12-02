import Foundation
import SumiLanguage

enum CollectionPresentation {
    struct SerializedGroup {
        var title: String
        var items: [[String: Any]]
    }

    static func serialize(
        name: String,
        collectionConfig: CollectionConfig,
        items: [CustomCollectionItem],
        siteConfig: SumiConfig,
        timeZone: TimeZone
    ) -> [String: Any] {
        let fields = collectionConfig.fields ?? []
        let fieldByKey = Dictionary(uniqueKeysWithValues: fields.map { ($0.key, $0) })
        let sorted = sortItems(items, config: collectionConfig, fieldByKey: fieldByKey)
        let grouped = groupItems(sorted, config: collectionConfig, fieldByKey: fieldByKey, timeZone: timeZone)

        let path = collectionConfig.effectivePath(name: name)
        let baseURL = siteConfig.site.url.replacingOccurrences(of: #"/$"#, with: "", options: .regularExpression)
        let canonicalUrl = "\(baseURL)\(path)"
        let encodedName = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name

        let serializedGroups: [[String: Any]] = grouped.map { group in
            [
                "title": group.title,
                "items": group.items.map { item in
                    serializeItem(
                        item,
                        fields: fields,
                        groupByKey: collectionConfig.groupBy,
                        groupByIsDate: isDateField(collectionConfig.groupBy, fieldByKey: fieldByKey),
                        timeZone: timeZone
                    )
                }
            ]
        }

        let flatItems: [[String: Any]] = sorted.map { item in
            serializeItem(
                item,
                fields: fields,
                groupByKey: collectionConfig.groupBy,
                groupByIsDate: isDateField(collectionConfig.groupBy, fieldByKey: fieldByKey),
                timeZone: timeZone
            )
        }

        let serializedFields: [[String: Any]] = fields.map { field in
            [
                "key": field.key,
                "label": field.label,
                "type": field.type.rawValue,
                "options": field.options ?? [],
                "showInList": field.showInList ?? true
            ]
        }

        return [
            "name": name,
            "title": collectionConfig.title,
            "description": collectionConfig.description ?? "",
            "path": path,
            "canonicalUrl": canonicalUrl,
            "visibility": collectionConfig.effectiveVisibility.rawValue,
            "layout": collectionConfig.effectiveLayout.rawValue,
            "isGrid": collectionConfig.effectiveLayout == .grid,
            "isList": collectionConfig.effectiveLayout == .list,
            "groupBy": collectionConfig.groupBy ?? "",
            "sortBy": collectionConfig.sortBy ?? "",
            "sortOrder": collectionConfig.effectiveSortOrder.rawValue,
            "fields": serializedFields,
            "items": flatItems,
            "groups": serializedGroups,
            "itemCount": sorted.count,
            "reservationsEnabled": collectionConfig.reservationsEnabled,
            "defaultRevealDate": collectionConfig.reservations?.defaultRevealDate ?? "",
            "stateEndpoint": "/_sumi/collections/\(encodedName)/state",
            "reserveEndpoint": "/_sumi/collections/\(encodedName)/reserve",
            "unreserveEndpoint": "/_sumi/collections/\(encodedName)/unreserve"
        ]
    }

    static func sortItems(
        _ items: [CustomCollectionItem],
        config: CollectionConfig,
        fieldByKey: [String: CollectionFieldConfig]
    ) -> [CustomCollectionItem] {
        guard let sortBy = config.sortBy?.trimmingCharacters(in: .whitespacesAndNewlines), !sortBy.isEmpty else {
            return items
        }
        let descending = config.effectiveSortOrder == .desc
        let field = fieldByKey[sortBy]
        return items.sorted { lhs, rhs in
            let comparison = compareItems(lhs, rhs, key: sortBy, field: field)
            if comparison == .orderedSame {
                let lhsTitle = itemTitle(lhs).lowercased()
                let rhsTitle = itemTitle(rhs).lowercased()
                if lhsTitle != rhsTitle {
                    return lhsTitle < rhsTitle
                }
                return lhs.slug < rhs.slug
            }
            return descending ? (comparison == .orderedDescending) : (comparison == .orderedAscending)
        }
    }

    private static func compareItems(
        _ lhs: CustomCollectionItem,
        _ rhs: CustomCollectionItem,
        key: String,
        field: CollectionFieldConfig?
    ) -> ComparisonResult {
        if key == "title" {
            return itemTitle(lhs).localizedCaseInsensitiveCompare(itemTitle(rhs))
        }
        let lhsVal = lhs.frontmatter[key]
        let rhsVal = rhs.frontmatter[key]
        if lhsVal == nil && rhsVal == nil { return .orderedSame }
        if lhsVal == nil { return .orderedDescending }
        if rhsVal == nil { return .orderedAscending }

        let type = field?.type
        if type == .date || key == "date" {
            let lhsDate = lhsVal?.string.flatMap(ContentLoader.parseDate)
            let rhsDate = rhsVal?.string.flatMap(ContentLoader.parseDate)
            if let lhsDate, let rhsDate {
                if lhsDate == rhsDate { return .orderedSame }
                return lhsDate < rhsDate ? .orderedAscending : .orderedDescending
            }
        }
        if type == .number || type == .rating {
            let lhsNum = numericValue(lhsVal)
            let rhsNum = numericValue(rhsVal)
            if let lhsNum, let rhsNum {
                if lhsNum == rhsNum { return .orderedSame }
                return lhsNum < rhsNum ? .orderedAscending : .orderedDescending
            }
        }
        if type == .select, let options = field?.options, !options.isEmpty {
            let lhsStr = stringValue(lhsVal)
            let rhsStr = stringValue(rhsVal)
            let lhsIndex = options.firstIndex { $0.caseInsensitiveCompare(lhsStr) == .orderedSame }
            let rhsIndex = options.firstIndex { $0.caseInsensitiveCompare(rhsStr) == .orderedSame }
            if let lhsIndex, let rhsIndex {
                if lhsIndex == rhsIndex { return .orderedSame }
                return lhsIndex < rhsIndex ? .orderedAscending : .orderedDescending
            }
        }
        if type == .boolean {
            let lhsBool = boolValue(lhsVal) ?? false
            let rhsBool = boolValue(rhsVal) ?? false
            if lhsBool == rhsBool { return .orderedSame }
            return lhsBool ? .orderedDescending : .orderedAscending
        }
        return stringValue(lhsVal).localizedCaseInsensitiveCompare(stringValue(rhsVal))
    }

    private static func groupItems(
        _ items: [CustomCollectionItem],
        config: CollectionConfig,
        fieldByKey: [String: CollectionFieldConfig],
        timeZone: TimeZone
    ) -> [(title: String, items: [CustomCollectionItem])] {
        guard let groupBy = config.groupBy?.trimmingCharacters(in: .whitespacesAndNewlines), !groupBy.isEmpty else {
            return [(title: "", items: items)]
        }

        let field = fieldByKey[groupBy]
        let dateGroup = isDateField(groupBy, fieldByKey: fieldByKey)
        var buckets: [String: [CustomCollectionItem]] = [:]
        let uncategorizedKey = "__sumi_other__"

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone

        for item in items {
            let raw = item.frontmatter[groupBy]
            let bucketKey: String
            if dateGroup {
                if let dateStr = raw?.string, let date = ContentLoader.parseDate(dateStr) {
                    bucketKey = String(calendar.component(.year, from: date))
                } else {
                    bucketKey = uncategorizedKey
                }
            } else {
                let text = stringValue(raw).trimmingCharacters(in: .whitespacesAndNewlines)
                bucketKey = text.isEmpty ? uncategorizedKey : text
            }
            buckets[bucketKey, default: []].append(item)
        }

        let nonOtherKeys = buckets.keys.filter { $0 != uncategorizedKey }
        let orderedKeys: [String]
        if dateGroup {
            orderedKeys = nonOtherKeys.sorted { (Int($0) ?? 0) > (Int($1) ?? 0) }
        } else if field?.type == .select, let options = field?.options, !options.isEmpty {
            var remaining = Set(nonOtherKeys)
            var ordered: [String] = []
            for option in options {
                if let match = remaining.first(where: { $0.caseInsensitiveCompare(option) == .orderedSame }) {
                    ordered.append(match)
                    remaining.remove(match)
                }
            }
            ordered.append(contentsOf: remaining.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending })
            orderedKeys = ordered
        } else {
            orderedKeys = nonOtherKeys.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        }

        var result: [(title: String, items: [CustomCollectionItem])] = orderedKeys.compactMap { key in
            guard let groupItems = buckets[key], !groupItems.isEmpty else { return nil }
            return (title: key, items: groupItems)
        }
        if let otherItems = buckets[uncategorizedKey], !otherItems.isEmpty {
            result.append((title: "Other", items: otherItems))
        }
        return result
    }

    private static func serializeItem(
        _ item: CustomCollectionItem,
        fields: [CollectionFieldConfig],
        groupByKey: String?,
        groupByIsDate: Bool,
        timeZone: TimeZone
    ) -> [String: Any] {
        var output = serializeCustomCollectionItem(item, timeZone: timeZone)
        let title = itemTitle(item)
        output["title"] = title
        output["hasBody"] = !item.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let quantityLimit = Self.quantityLimit(for: item)
        output["quantityLimit"] = quantityLimit
        output["isUnlimitedQuantity"] = quantityLimit == 0

        let primaryImageField = fields.first(where: { $0.type == .image })
        let imageValue: String = {
            if let key = primaryImageField?.key,
               let value = stringValue(item.frontmatter[key]).nonEmptyTrimmed {
                return value
            }
            for fallback in ["image", "cover", "poster"] {
                if let value = stringValue(item.frontmatter[fallback]).nonEmptyTrimmed {
                    return value
                }
            }
            return ""
        }()
        output["image"] = imageValue

        let primaryURLField = fields.first(where: { $0.type == .url })
        let linkValue: String = {
            if let key = primaryURLField?.key,
               let value = stringValue(item.frontmatter[key]).nonEmptyTrimmed {
                return value
            }
            if let value = stringValue(item.frontmatter["url"]).nonEmptyTrimmed {
                return value
            }
            return ""
        }()
        output["link"] = linkValue
        output["linkLabel"] = primaryURLField?.label ?? "View"

        var metaFields: [[String: Any]] = []
        for field in fields {
            if field.showInList == false { continue }
            if field.key == primaryImageField?.key || field.key == primaryURLField?.key { continue }
            if field.key == "quantity" { continue }
            if !groupByIsDate, let groupByKey, field.key == groupByKey { continue }
            guard let raw = item.frontmatter[field.key] else { continue }
            guard let display = formatFieldValue(raw, field: field, timeZone: timeZone), !display.isEmpty else {
                continue
            }
            var entry: [String: Any] = [
                "key": field.key,
                "label": field.label,
                "type": field.type.rawValue,
                "display": display,
                "isRating": field.type == .rating,
                "isUrl": field.type == .url,
                "isBoolean": field.type == .boolean
            ]
            if field.type == .url {
                entry["href"] = stringValue(raw).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            metaFields.append(entry)
        }
        output["metaFields"] = metaFields
        return output
    }

    private static func formatFieldValue(
        _ value: FrontmatterValue,
        field: CollectionFieldConfig,
        timeZone: TimeZone
    ) -> String? {
        switch field.type {
        case .image:
            return nil
        case .text, .select:
            return stringValue(value).nonEmptyTrimmed
        case .url:
            guard let raw = stringValue(value).nonEmptyTrimmed else { return nil }
            if let host = URL(string: raw)?.host?.replacingOccurrences(of: #"^www\."#, with: "", options: .regularExpression),
               !host.isEmpty {
                return host
            }
            return raw
        case .number:
            guard let num = numericValue(value) else { return stringValue(value).nonEmptyTrimmed }
            if num.rounded() == num {
                return String(Int(num))
            }
            return String(num)
        case .rating:
            guard let num = numericValue(value) else { return stringValue(value).nonEmptyTrimmed }
            let clamped = max(0, min(5, num))
            let whole = Int(clamped.rounded())
            let filled = String(repeating: "★", count: whole)
            let empty = String(repeating: "☆", count: max(0, 5 - whole))
            return "\(filled)\(empty)"
        case .date:
            guard let raw = stringValue(value).nonEmptyTrimmed else { return nil }
            if let date = ContentLoader.parseDate(raw) {
                return ContentLoader.dateDisplay(date, timeZone: timeZone)
            }
            return raw
        case .boolean:
            guard let flag = boolValue(value) else { return nil }
            return flag ? field.label : nil
        }
    }

    private static func isDateField(_ key: String?, fieldByKey: [String: CollectionFieldConfig]) -> Bool {
        guard let key = key?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty else { return false }
        if key == "date" { return true }
        return fieldByKey[key]?.type == .date
    }

    static func quantityLimit(for item: CustomCollectionItem) -> Int {
        guard let raw = item.frontmatter["quantity"] else { return 1 }
        switch raw {
        case .number(let n):
            let rounded = Int(n.rounded())
            return rounded <= 0 ? 0 : rounded
        case .string(let s):
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if trimmed == "unlimited" || trimmed == "infinite" || trimmed == "any" || trimmed == "0" {
                return 0
            }
            if let n = Int(trimmed) {
                return n <= 0 ? 0 : n
            }
            return 1
        default:
            return 1
        }
    }

    private static func itemTitle(_ item: CustomCollectionItem) -> String {
        if let title = item.frontmatter["title"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        return item.slug
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: "_", with: " ")
            .capitalized
    }

    private static func stringValue(_ value: FrontmatterValue?) -> String {
        guard let value else { return "" }
        switch value {
        case .string(let s): return s
        case .number(let n): return n.rounded() == n ? String(Int64(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        case .array(let arr): return arr.map { stringValue($0) }.filter { !$0.isEmpty }.joined(separator: ", ")
        case .object: return ""
        }
    }

    private static func numericValue(_ value: FrontmatterValue?) -> Double? {
        guard let value else { return nil }
        switch value {
        case .number(let n): return n
        case .string(let s): return Double(s.trimmingCharacters(in: .whitespacesAndNewlines))
        default: return nil
        }
    }

    private static func boolValue(_ value: FrontmatterValue?) -> Bool? {
        guard let value else { return nil }
        switch value {
        case .bool(let b): return b
        case .string(let s):
            switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "true", "yes", "1": return true
            case "false", "no", "0": return false
            default: return nil
            }
        default: return nil
        }
    }
}

private extension String {
    var nonEmptyTrimmed: String? {
        let trimmed = trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
